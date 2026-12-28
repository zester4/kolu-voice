import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import {
  authorizeRecallVideoUpgrade,
  BotFrameThrottle,
  flattenHeaders,
  forwardScreenshareFrame,
  handleRecallVideoSocket,
  isScreensharePngEvent,
  parseJsonFrame,
  recallVideoThrottleMs,
  recallVideoWebhookUrl,
  recallWebhookHeaders,
  RECALL_VIDEO_PATH,
  rejectUpgrade,
  screenshareBotId,
  signRecallPayload,
} from "./recall-video.js";

const SECRET =
  "whsec_" + Buffer.from("test-recall-workspace-secret-bytes").toString("base64");

function upgradeHeaders(input: {
  id?: string;
  timestamp?: string;
  signature?: string;
  svix?: boolean;
}): Record<string, string> {
  const id = input.id ?? "msg_upgrade_test";
  const timestamp = input.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature =
    input.signature ?? `v1,${signRecallPayload(SECRET, id, timestamp, "")}`;
  if (input.svix) {
    return {
      "svix-id": id,
      "svix-signature": signature,
      "svix-timestamp": timestamp,
    };
  }
  return {
    "webhook-id": id,
    "webhook-signature": signature,
    "webhook-timestamp": timestamp,
  };
}

function screenshareFrame(botId: string, type: "screenshare" | "webcam" = "screenshare") {
  return {
    data: {
      bot: { id: botId, metadata: {} },
      data: {
        buffer: "iVBORw0KGgo=",
        participant: { id: 1, name: "Ada" },
        timestamp: { absolute: "2026-12-28T00:00:00.000Z", relative: 1.5 },
        type,
      },
      realtime_endpoint: { id: "ep_1", metadata: {} },
      recording: { id: "rec_1", metadata: {} },
      video_separate: { id: "vid_1", metadata: {} },
    },
    event: "video_separate_png.data",
  };
}

describe("Recall WebSocket upgrade verification", () => {
  it("accepts a valid workspace signature over an empty payload", () => {
    const decision = authorizeRecallVideoUpgrade({
      headers: upgradeHeaders({}),
      secret: SECRET,
    });
    assert.deepEqual(decision, { ok: true });
  });

  it("accepts legacy svix-* headers with the same HMAC", () => {
    const decision = authorizeRecallVideoUpgrade({
      headers: upgradeHeaders({ svix: true }),
      secret: SECRET,
    });
    assert.deepEqual(decision, { ok: true });
  });

  it("rejects missing verification headers with 401", () => {
    const decision = authorizeRecallVideoUpgrade({
      headers: {},
      secret: SECRET,
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.status, 401);
    }
  });

  it("rejects a wrong signature with 401", () => {
    const decision = authorizeRecallVideoUpgrade({
      headers: upgradeHeaders({ signature: "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" }),
      secret: SECRET,
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.status, 401);
    }
  });

  it("rejects an expired timestamp with 401", () => {
    const timestamp = String(Math.floor(Date.now() / 1000) - 301);
    const decision = authorizeRecallVideoUpgrade({
      headers: upgradeHeaders({ timestamp }),
      secret: SECRET,
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.status, 401);
    }
  });

  it("rejects a missing workspace secret with 503", () => {
    const decision = authorizeRecallVideoUpgrade({
      headers: upgradeHeaders({}),
      secret: "",
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.status, 503);
    }
  });

  it("rejects a missing workspace secret even when headers are present", () => {
    const previous = process.env.RECALL_WORKSPACE_VERIFICATION_SECRET;
    delete process.env.RECALL_WORKSPACE_VERIFICATION_SECRET;
    try {
      const decision = authorizeRecallVideoUpgrade({
        headers: upgradeHeaders({}),
      });
      assert.equal(decision.ok, false);
      if (!decision.ok) {
        assert.equal(decision.status, 503);
      }
    } finally {
      if (previous === undefined) {
        delete process.env.RECALL_WORKSPACE_VERIFICATION_SECRET;
      } else {
        process.env.RECALL_WORKSPACE_VERIFICATION_SECRET = previous;
      }
    }
  });
});

describe("screenshare filtering and per-bot throttling", () => {
  it("keeps screenshare frames and drops webcam frames", () => {
    assert.equal(isScreensharePngEvent(screenshareFrame("bot-a")), true);
    assert.equal(isScreensharePngEvent(screenshareFrame("bot-a", "webcam")), false);
    assert.equal(
      isScreensharePngEvent({ event: "participant_events.join", data: {} }),
      false
    );
  });

  it("ignores malformed JSON frames", () => {
    assert.equal(parseJsonFrame("{not json"), undefined);
    assert.equal(parseJsonFrame(""), undefined);
  });

  it("reads the bot id and falls back to default", () => {
    assert.equal(screenshareBotId(screenshareFrame("bot-a")), "bot-a");
    assert.equal(screenshareBotId({ event: "video_separate_png.data" }), "default");
  });

  it("forwards at most one frame per bot every 5 seconds", () => {
    const throttle = new BotFrameThrottle(5000);
    assert.equal(throttle.shouldForward("bot-a", 1_000), true);
    assert.equal(throttle.shouldForward("bot-a", 5_999), false);
    assert.equal(throttle.shouldForward("bot-b", 2_000), true);
    assert.equal(throttle.shouldForward("bot-a", 6_000), true);
  });

  it("clears throttle entries so a later socket can start fresh", () => {
    const throttle = new BotFrameThrottle(5000);
    assert.equal(throttle.shouldForward("bot-a", 1_000), true);
    throttle.clear();
    assert.equal(throttle.size, 0);
    assert.equal(throttle.shouldForward("bot-a", 1_100), true);
  });

  it("defaults the throttle interval to 5000 ms", () => {
    assert.equal(recallVideoThrottleMs(undefined), 5000);
    assert.equal(recallVideoThrottleMs(""), 5000);
    assert.equal(recallVideoThrottleMs("2500"), 2500);
    assert.equal(recallVideoThrottleMs("nope"), 5000);
  });
});

describe("signed HTTP forwarding to Kolu", () => {
  it("POSTs the raw frame with a valid Standard Webhooks signature", async () => {
    const rawJson = JSON.stringify(screenshareFrame("bot-forward"));
    const received: {
      body?: string;
      headers?: IncomingMessage["headers"];
      method?: string;
      url?: string;
    } = {};

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        received.body = Buffer.concat(chunks).toString("utf8");
        received.headers = req.headers;
        received.method = req.method;
        received.url = req.url;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ received: true }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const koluBaseUrl = `http://127.0.0.1:${address.port}`;

    try {
      await forwardScreenshareFrame({
        koluBaseUrl: `${koluBaseUrl}/`,
        rawJson,
        secret: SECRET,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }

    assert.equal(received.method, "POST");
    assert.equal(received.url, "/api/webhooks/recall/video");
    assert.equal(received.body, rawJson);
    assert.equal(received.headers?.["content-type"], "application/json");

    const messageId = received.headers?.["webhook-id"];
    const timestamp = received.headers?.["webhook-timestamp"];
    const signature = received.headers?.["webhook-signature"];
    assert.equal(typeof messageId, "string");
    assert.equal(typeof timestamp, "string");
    assert.equal(typeof signature, "string");
    assert.match(String(signature), /^v1,/);

    const expected = createHmac(
      "sha256",
      Buffer.from(SECRET.slice("whsec_".length), "base64")
    )
      .update(`${messageId}.${timestamp}.${rawJson}`)
      .digest("base64");
    assert.equal(signature, `v1,${expected}`);
    assert.equal(
      recallVideoWebhookUrl(`${koluBaseUrl}/`),
      `${koluBaseUrl}/api/webhooks/recall/video`
    );
  });

  it("builds freshly signed headers for a payload", () => {
    const payload = '{"event":"video_separate_png.data"}';
    const headers = recallWebhookHeaders(SECRET, payload, 1_700_000_000_000, "msg_fixed");
    assert.equal(headers["webhook-id"], "msg_fixed");
    assert.equal(headers["webhook-timestamp"], "1700000000");
    assert.equal(
      headers["webhook-signature"],
      `v1,${signRecallPayload(SECRET, "msg_fixed", "1700000000", payload)}`
    );
  });
});

describe("live /recall-video socket filtering", () => {
  it("forwards only throttled screenshare frames from a connected socket", async () => {
    const posts: string[] = [];
    const httpServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on("end", () => {
        posts.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const httpAddress = httpServer.address();
    assert.ok(httpAddress && typeof httpAddress === "object");

    const wss = new WebSocketServer({ port: 0 });
    if (wss.address() === null) {
      await new Promise<void>((resolve) => {
        wss.once("listening", () => resolve());
      });
    }
    wss.on("connection", (socket) => {
      handleRecallVideoSocket(socket, {
        koluBaseUrl: `http://127.0.0.1:${httpAddress.port}`,
        secret: SECRET,
        throttleMs: 5000,
      });
    });
    const wsAddress = wss.address();
    assert.ok(wsAddress && typeof wsAddress === "object");

    const client = new WebSocket(`ws://127.0.0.1:${wsAddress.port}`);
    await new Promise<void>((resolve, reject) => {
      client.on("open", () => resolve());
      client.on("error", reject);
    });

    const webcam = JSON.stringify(screenshareFrame("bot-live", "webcam"));
    const first = JSON.stringify(screenshareFrame("bot-live"));
    const secondFrame = screenshareFrame("bot-live");
    secondFrame.data.data.timestamp = {
      absolute: "2026-12-28T00:00:01.000Z",
      relative: 2,
    };
    const second = JSON.stringify(secondFrame);

    client.send("{bad");
    client.send(webcam);
    client.send(first);
    client.send(second);

    await new Promise((resolve) => setTimeout(resolve, 150));
    client.close();
    await new Promise<void>((resolve) => {
      client.on("close", () => resolve());
    });

    wss.close();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => (error ? reject(error) : resolve()));
    });

    assert.deepEqual(posts, [first]);
  });
});

describe("Recall /recall-video upgrade handshake", () => {
  async function withUpgradeServer(
    secret: string | undefined,
    run: (port: number) => Promise<void>
  ): Promise<void> {
    const server = createServer();
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== RECALL_VIDEO_PATH) {
        socket.destroy();
        return;
      }
      const decision = authorizeRecallVideoUpgrade({
        headers: req.headers,
        secret,
      });
      if (!decision.ok) {
        rejectUpgrade(socket, decision.status, decision.message);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      await run(address.port);
    } finally {
      wss.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  function handshakeStatus(
    port: number,
    headers: Record<string, string>
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const client = new WebSocket(`ws://127.0.0.1:${port}${RECALL_VIDEO_PATH}`, {
        headers,
      });
      client.on("open", () => {
        client.close();
        resolve(101);
      });
      client.on("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
      });
      client.on("error", (error) => {
        reject(error);
      });
    });
  }

  it("accepts a signed upgrade", async () => {
    await withUpgradeServer(SECRET, async (port) => {
      assert.equal(await handshakeStatus(port, upgradeHeaders({})), 101);
    });
  });

  it("returns 401 for a missing or invalid signature", async () => {
    await withUpgradeServer(SECRET, async (port) => {
      assert.equal(await handshakeStatus(port, {}), 401);
      assert.equal(
        await handshakeStatus(
          port,
          upgradeHeaders({ signature: "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" })
        ),
        401
      );
    });
  });

  it("returns 503 when the workspace secret is not configured", async () => {
    await withUpgradeServer(undefined, async (port) => {
      assert.equal(await handshakeStatus(port, upgradeHeaders({})), 503);
    });
  });
});

describe("header flattening", () => {
  it("lowercases names and joins array values", () => {
    assert.deepEqual(
      flattenHeaders({
        "Webhook-Id": "msg_1",
        "webhook-signature": ["v1,abc", "v1,def"],
      }),
      {
        "webhook-id": "msg_1",
        "webhook-signature": "v1,abc,v1,def",
      }
    );
  });
});
