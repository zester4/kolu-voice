// Always-on entry point. Serves:
//   POST /twilio/voice  Twilio asks here what to do with a call (TwiML).
//   WS   /media         Twilio streams the call audio here.
//   WS   /recall-video  Recall.ai streams screenshare PNG frames here.
//   GET  /healthz       Railway health check.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocketServer } from "ws";
import {
  callKolu,
  isValidMediaToken,
  isValidTwilioSignature,
  mediaToken,
  requireEnv,
} from "./kolu.js";
import {
  authorizeRecallVideoUpgrade,
  handleRecallVideoSocket,
  RECALL_VIDEO_MAX_PAYLOAD_BYTES,
  RECALL_VIDEO_PATH,
  recallWorkspaceSecret,
  rejectUpgrade,
} from "./recall-video.js";
import { type CallConfig, handleMediaStream, type PendingCall } from "./session.js";

const PUBLIC_BASE_URL = requireEnv("PUBLIC_BASE_URL").replace(/\/$/, "");
const KOLU_BASE_URL = requireEnv("KOLU_BASE_URL").replace(/\/$/, "");
// Must match QUEUE_NAME in Kolu (lib/voice/queue-rules.ts).
const QUEUE_NAME = "inbound";
const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY_BYTES = 16 * 1024;

// A call's configuration is not kept here. When its media stream opens, the bridge asks
// Kolu to claim it. Kolu keeps the pending calls in its database and gives each one out
// once, so any bridge instance can take any call.
async function claimFromKolu(callId: string): Promise<PendingCall | undefined> {
  const claimed = await callKolu<PendingCall>("claim", { callId });
  return claimed ?? undefined;
}

function sendXml(res: ServerResponse, status: number, xml: string) {
  res.writeHead(status, { "content-type": "text/xml; charset=utf-8" });
  res.end(`<?xml version="1.0" encoding="UTF-8"?>${xml}`);
}

function sendText(res: ServerResponse, status: number, text: string) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
}

async function readForm(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new Error("body too large");
    }
    chunks.push(chunk as Buffer);
  }
  const params = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"));
  return Object.fromEntries(params.entries());
}

async function handleVoiceWebhook(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
) {
  const params = await readForm(req);
  const callId = url.searchParams.get("callId");

  // Kolu finds the call by callId for outbound calls, and by the dialled
  // number for inbound calls. It answers with the agent's configuration and
  // the subaccount's auth token, which Twilio's signature needs.
  const resolved = await callKolu<{
    accountSid: string;
    authToken: string;
    callId: string;
    config: CallConfig;
    queued?: boolean;
  }>("resolve", callId
    ? { callId }
    : {
        callSid: params.CallSid,
        direction: "inbound",
        from: params.From,
        to: params.To,
      });

  if (!resolved) {
    sendXml(
      res,
      200,
      "<Response><Say>This number is not in service.</Say><Hangup/></Response>"
    );
    return;
  }

  const signature = req.headers["x-twilio-signature"];
  const valid =
    typeof signature === "string" &&
    isValidTwilioSignature(
      resolved.authToken,
      `${PUBLIC_BASE_URL}${req.url ?? ""}`,
      params,
      signature
    );
  if (!valid) {
    sendText(res, 403, "forbidden");
    return;
  }

  // No free slot: the caller waits on hold in the queue. Kolu moves them to the front of the
  // queue when a slot frees, and Twilio then requests this webhook again with the callId.
  if (resolved.queued) {
    sendXml(
      res,
      200,
      `<Response><Enqueue waitUrl="${KOLU_BASE_URL}/api/voice/hold" waitUrlMethod="POST">${QUEUE_NAME}</Enqueue></Response>`
    );
    return;
  }

  // The URL carries the call id and a token that only this bridge can make, so the media
  // connection can be checked before it is accepted.
  const mediaUrl = `${PUBLIC_BASE_URL.replace(/^http/, "ws")}/media?callId=${encodeURIComponent(resolved.callId)}&t=${mediaToken(resolved.callId)}`;
  sendXml(
    res,
    200,
    `<Response><Connect><Stream url="${mediaUrl}"><Parameter name="callId" value="${resolved.callId}"/></Stream></Connect></Response>`
  );
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", PUBLIC_BASE_URL);
  if (req.method === "GET" && url.pathname === "/healthz") {
    sendText(res, 200, "ok");
    return;
  }
  if (req.method === "POST" && url.pathname === "/twilio/voice") {
    handleVoiceWebhook(req, res, url).catch((error: unknown) => {
      console.error(
        "[voice] webhook failed",
        error instanceof Error ? error.name : "UnknownError"
      );
      if (!res.headersSent) {
        sendXml(
          res,
          200,
          "<Response><Say>Sorry, something went wrong. Please try again later.</Say><Hangup/></Response>"
        );
      }
    });
    return;
  }
  sendText(res, 404, "not found");
});

// Off by default. See the upgrade handler.
const MEDIA_TOKEN_ENFORCE = process.env.MEDIA_TOKEN_ENFORCE === "1";

const mediaServer = new WebSocketServer({ noServer: true });
const recallVideoServer = new WebSocketServer({
  maxPayload: RECALL_VIDEO_MAX_PAYLOAD_BYTES,
  noServer: true,
});

mediaServer.on("connection", (socket) => {
  handleMediaStream(socket, claimFromKolu);
});

recallVideoServer.on("connection", (socket) => {
  const secret = recallWorkspaceSecret();
  if (!secret) {
    socket.close();
    return;
  }
  handleRecallVideoSocket(socket, {
    koluBaseUrl: KOLU_BASE_URL,
    secret,
  });
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", PUBLIC_BASE_URL);
  if (url.pathname === RECALL_VIDEO_PATH) {
    const decision = authorizeRecallVideoUpgrade({ headers: req.headers });
    if (!decision.ok) {
      console.warn("[recall-video] upgrade rejected", { status: decision.status });
      rejectUpgrade(socket, decision.status, decision.message);
      return;
    }
    recallVideoServer.handleUpgrade(req, socket, head, (ws) => {
      recallVideoServer.emit("connection", ws, req);
    });
    return;
  }
  if (url.pathname !== "/media") {
    socket.destroy();
    return;
  }
  // Check that the media connection is for a call this bridge resolved. By default this
  // only logs a failure, so a rollout cannot break calls if Twilio drops the query string.
  // Set MEDIA_TOKEN_ENFORCE=1 to refuse those connections once the logs show every call
  // arrives with a valid token.
  const callId = url.searchParams.get("callId") ?? "";
  const token = url.searchParams.get("t") ?? "";
  const valid = Boolean(callId && token && isValidMediaToken(callId, token));
  if (!valid) {
    console.warn("[media] connection without a valid token", {
      enforced: MEDIA_TOKEN_ENFORCE,
      hasCallId: Boolean(callId),
      hasToken: Boolean(token),
    });
    if (MEDIA_TOKEN_ENFORCE) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
  }
  mediaServer.handleUpgrade(req, socket, head, (ws) => {
    mediaServer.emit("connection", ws, req);
  });
});

server.listen(PORT, () => {
  console.log(`[voice] bridge listening on ${PORT}`);
});
