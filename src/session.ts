// One live phone call: the Twilio media stream on one side, the Deepgram Voice
// Agent on the other. Audio is relayed as mulaw 8 kHz, which is what Twilio
// sends and expects, so no conversion happens here.
import WebSocket from "ws";
import { callKolu, requireEnv, updateTwilioCall } from "./kolu.js";

// What Kolu sends for one call. The bridge adds the audio format and the
// functions it handles itself.
export type CallConfig = {
  greeting: string;
  listen: Record<string, unknown>;
  speak: Record<string, unknown>;
  functions?: Array<{
    description: string;
    name: string;
    parameters: Record<string, unknown>;
  }>;
  think: { provider: Record<string, unknown>; prompt: string };
  thinkLive?: Record<string, unknown>;
  transferNumber: string | null;
};

export type PendingCall = {
  accountSid: string;
  authToken: string;
  callId: string;
  config: CallConfig;
};

const DEEPGRAM_KEY = requireEnv("DEEPGRAM_API_KEY");
const AGENT_URL = "wss://agent.deepgram.com/v1/agent/converse";
const FLUSH_MS = 4000;
const MAX_QUEUED_AUDIO_BYTES = 480_000;
const HANGUP_FALLBACK_MS = 15_000;

// Functions the model may call. transfer_to_owner and end_call act on the phone
// call directly. Everything else, including take_message and the owner's tools,
// runs in Kolu.
const FUNCTIONS = [
  {
    description:
      "Take a message for the business owner when the caller wants them to call back or needs something passed on. Call it once you have the caller's name and the reason.",
    name: "take_message",
    parameters: {
      properties: {
        callback_number: {
          description: "A number to call back, if the caller gave one",
          type: "string",
        },
        caller_name: { description: "The caller's name", type: "string" },
        reason: {
          description: "What the caller wants or needs",
          type: "string",
        },
      },
      required: ["caller_name", "reason"],
      type: "object",
    },
  },
  {
    description:
      "Transfer the caller to the business owner. Use only when the caller asks for a person and the business has set a transfer number.",
    defer_until_eot: true,
    name: "transfer_to_owner",
    parameters: {
      properties: {
        reason: { description: "Why the caller is being transferred", type: "string" },
      },
      required: ["reason"],
      type: "object",
    },
  },
  {
    description:
      "End the call. Use it after the caller has no more requests and you have said goodbye.",
    defer_until_eot: true,
    name: "end_call",
    parameters: { properties: {}, type: "object" },
  },
];

type TwilioEvent = {
  event: string;
  media?: { payload: string };
  start?: {
    callSid: string;
    customParameters?: Record<string, string>;
    streamSid: string;
  };
};

type AgentFunctionCall = {
  arguments: string;
  client_side: boolean;
  id: string;
  name: string;
};

type Turn = { at: string; role: "assistant" | "user"; text: string };

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "\u0026amp;")
    .replace(/</g, "\u0026lt;")
    .replace(/>/g, "\u0026gt;")
    .replace(/"/g, "\u0026quot;");
}

function agentSettings(config: CallConfig) {
  return {
    agent: {
      greeting: config.greeting,
      language: "en",
      listen: config.listen,
      speak: config.speak,
      think: {
        functions: [...FUNCTIONS, ...(config.functions ?? [])],
        prompt: config.think.prompt,
        provider: config.think.provider,
      },
      ...(config.thinkLive ? { think_live: config.thinkLive } : {}),
    },
    audio: {
      input: { encoding: "mulaw", sample_rate: 8000 },
      output: { container: "none", encoding: "mulaw", sample_rate: 8000 },
    },
    type: "Settings",
  };
}

// Runs one call. `claim` asks Kolu for the call's configuration when the stream
// opens. Kolu gives it out once, so a call cannot be used twice.
export function handleMediaStream(
  twilio: WebSocket,
  claim: (callId: string) => Promise<PendingCall | undefined>
): void {
  let streamSid = "";
  let callSid = "";
  let call: PendingCall | null = null;
  let agent: WebSocket | null = null;
  let agentReady = false;
  let queuedAudio: Buffer[] = [];
  let queuedBytes = 0;
  let turns: Turn[] = [];
  let flushTimer: NodeJS.Timeout | null = null;
  let finished = false;
  let endingCall = false;
  const startedAt = Date.now();

  const sendTwilio = (message: Record<string, unknown>) => {
    if (twilio.readyState === WebSocket.OPEN) {
      twilio.send(JSON.stringify(message));
    }
  };

  const flushTurns = async () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!(call && turns.length)) {
      return;
    }
    const batch = turns;
    turns = [];
    try {
      await callKolu("turns", { callId: call.callId, turns: batch });
    } catch (error) {
      turns = [...batch, ...turns].slice(-500);
      console.error("[voice] transcript save failed", errorName(error));
    }
  };

  const scheduleFlush = () => {
    flushTimer ??= setTimeout(() => {
      flushTurns().catch(() => undefined);
    }, FLUSH_MS);
  };

  const hangUp = async () => {
    if (!(call && callSid)) {
      return;
    }
    try {
      await updateTwilioCall(
        { accountSid: call.accountSid, authToken: call.authToken, callSid },
        { status: "completed" }
      );
    } catch (error) {
      console.error("[voice] hang up failed", errorName(error));
    }
  };

  const finish = async (reason: string) => {
    if (finished) {
      return;
    }
    finished = true;
    await flushTurns();
    if (call) {
      await callKolu("end", {
        callId: call.callId,
        durationSeconds: Math.round((Date.now() - startedAt) / 1000),
        endedReason: reason,
      }).catch((error: unknown) =>
        console.error("[voice] end report failed", errorName(error))
      );
    }
    agent?.close();
    if (twilio.readyState === WebSocket.OPEN) {
      twilio.close();
    }
  };

  const runFunction = async (fn: AgentFunctionCall): Promise<string> => {
    try {
      if (fn.name === "transfer_to_owner") {
        const number = call?.config.transferNumber;
        if (!(call && number)) {
          return "No transfer number is set. Take a message instead.";
        }
        await updateTwilioCall(
          { accountSid: call.accountSid, authToken: call.authToken, callSid },
          {
            twiml: `<Response><Dial>${escapeXml(number)}</Dial></Response>`,
          }
        );
        return "The caller is being transferred now.";
      }
      if (fn.name === "end_call") {
        endingCall = true;
        setTimeout(() => {
          hangUp().catch(() => undefined);
        }, HANGUP_FALLBACK_MS);
        return "Say goodbye. The call ends when you finish.";
      }
      // Everything else, including take_message and the owner's tools, runs in Kolu.
      const reply = await callKolu<{ message: string }>("tool", {
        arguments: fn.arguments,
        callId: call?.callId,
        name: fn.name,
      });
      return reply?.message ?? "That did not work. Tell the caller you will pass it on.";
    } catch (error) {
      console.error("[voice] function failed", fn.name, errorName(error));
      return "That did not work. Tell the caller you will pass the message on.";
    }
  };

  const onAgentMessage = async (raw: WebSocket.RawData, isBinary: boolean) => {
    if (isBinary) {
      sendTwilio({
        event: "media",
        media: { payload: Buffer.from(raw as Buffer).toString("base64") },
        streamSid,
      });
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (message.type) {
      case "SettingsApplied": {
        agentReady = true;
        for (const chunk of queuedAudio) {
          agent?.send(chunk);
        }
        queuedAudio = [];
        queuedBytes = 0;
        return;
      }
      case "UserStartedSpeaking": {
        // The caller talked over the agent: drop what Twilio has buffered.
        sendTwilio({ event: "clear", streamSid });
        return;
      }
      case "ConversationText": {
        if (typeof message.content === "string") {
          turns.push({
            at: new Date().toISOString(),
            role: message.role === "user" ? "user" : "assistant",
            text: message.content.slice(0, 2000),
          });
          scheduleFlush();
        }
        return;
      }
      case "FunctionCallRequest": {
        const functions = (message.functions ?? []) as AgentFunctionCall[];
        // Every tool request the model makes. If none appears on a call where the
        // model spoke tool syntax, the model never asked for a tool.
        console.info("[voice] function call request", {
          clientSide: functions.map((fn) => fn.client_side === true),
          names: functions.map((fn) => fn.name),
        });
        for (const fn of functions) {
          if (!fn.client_side) {
            continue;
          }
          const content = await runFunction(fn);
          agent?.send(
            JSON.stringify({
              content,
              id: fn.id,
              name: fn.name,
              type: "FunctionCallResponse",
            })
          );
        }
        return;
      }
      case "AgentAudioDone": {
        if (endingCall) {
          await hangUp();
        }
        return;
      }
      case "Error": {
        console.error("[voice] agent error", String(message.code ?? "unknown"));
        return;
      }
      default:
        return;
    }
  };

  const openAgent = (config: CallConfig) => {
    agent = new WebSocket(AGENT_URL, {
      headers: { Authorization: `Token ${DEEPGRAM_KEY}` },
    });
    agent.on("open", () => {
      const settings = agentSettings(config);
      // Log the tool names, never their arguments or the caller's words.
      console.info("[voice] settings sent", {
        functions: settings.agent.think.functions.map((fn) => fn.name),
        model: (settings.agent.think.provider as { model?: unknown }).model,
      });
      agent?.send(JSON.stringify(settings));
    });
    agent.on("message", (raw, isBinary) => {
      onAgentMessage(raw, isBinary).catch((error: unknown) =>
        console.error("[voice] agent message failed", errorName(error))
      );
    });
    agent.on("close", () => {
      finish("agent_closed").catch(() => undefined);
    });
    agent.on("error", (error) => {
      console.error("[voice] agent socket error", errorName(error));
    });
  };

  const onStart = async (start: NonNullable<TwilioEvent["start"]>) => {
    streamSid = start.streamSid;
    callSid = start.callSid;
    const callId = start.customParameters?.callId;
    let pending: PendingCall | undefined;
    try {
      pending = callId ? await claim(callId) : undefined;
    } catch (error) {
      console.error("[voice] claim failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      pending = undefined;
    }
    if (!pending || twilio.readyState !== WebSocket.OPEN) {
      twilio.close();
      return;
    }
    call = pending;
    openAgent(pending.config);
  };

  const onMedia = (payload: string) => {
    const chunk = Buffer.from(payload, "base64");
    if (agentReady && agent?.readyState === WebSocket.OPEN) {
      agent.send(chunk);
      return;
    }
    // Keep the caller's first words until the agent is ready.
    if (queuedBytes + chunk.length <= MAX_QUEUED_AUDIO_BYTES) {
      queuedAudio.push(chunk);
      queuedBytes += chunk.length;
    }
  };

  twilio.on("message", (raw) => {
    let event: TwilioEvent;
    try {
      event = JSON.parse(raw.toString()) as TwilioEvent;
    } catch {
      return;
    }
    if (event.event === "start" && event.start) {
      void onStart(event.start);
    } else if (event.event === "media" && event.media) {
      onMedia(event.media.payload);
    } else if (event.event === "stop") {
      finish("caller_hung_up").catch(() => undefined);
    }
  });

  twilio.on("close", () => {
    finish("caller_hung_up").catch(() => undefined);
  });
  twilio.on("error", (error) => {
    console.error("[voice] twilio socket error", errorName(error));
  });
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}
