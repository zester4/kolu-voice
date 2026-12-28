// Recall.ai real-time screenshare frames arrive on /recall-video. This module
// verifies the WebSocket upgrade, keeps only screenshare PNGs, throttles them
// per bot, and forwards each kept frame to Kolu with a fresh Standard Webhooks
// signature. Voice traffic never goes through here.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";

export const RECALL_VIDEO_PATH = "/recall-video";
export const DEFAULT_RECALL_VIDEO_THROTTLE_MS = 5000;
export const RECALL_VIDEO_FORWARD_TIMEOUT_MS = 5000;
export const RECALL_TIMESTAMP_TOLERANCE_SEC = 300;
export const RECALL_VIDEO_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

const WHSEC_PREFIX = "whsec_";

export type RecallUpgradeDecision =
  | { ok: true }
  | { ok: false; status: 401 | 503; message: string };

export type RecallHeaderMap = Record<string, string>;

export function recallWorkspaceSecret(
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const value = env.RECALL_WORKSPACE_VERIFICATION_SECRET?.trim();
  return value ? value : undefined;
}

export function recallVideoThrottleMs(
  raw: string | undefined = process.env.RECALL_VIDEO_THROTTLE_MS
): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_RECALL_VIDEO_THROTTLE_MS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_RECALL_VIDEO_THROTTLE_MS;
  }
  return parsed;
}

export function flattenHeaders(headers: IncomingHttpHeaders): RecallHeaderMap {
  const flat: RecallHeaderMap = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      flat[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      flat[key.toLowerCase()] = value.join(",");
    }
  }
  return flat;
}

function signingKey(secret: string): Buffer | null {
  if (!secret.startsWith(WHSEC_PREFIX)) {
    return null;
  }
  const key = Buffer.from(secret.slice(WHSEC_PREFIX.length), "base64");
  return key.length > 0 ? key : null;
}

export function signRecallPayload(
  secret: string,
  messageId: string,
  timestamp: string,
  payload: string
): string {
  const key = signingKey(secret);
  if (!key) {
    throw new Error("Recall verification secret is missing or invalid.");
  }
  return createHmac("sha256", key)
    .update(`${messageId}.${timestamp}.${payload}`)
    .digest("base64");
}

export function recallWebhookHeaders(
  secret: string,
  payload: string,
  nowMs: number = Date.now(),
  messageId: string = `msg_${randomUUID()}`
): {
  "content-type": "application/json";
  "webhook-id": string;
  "webhook-signature": string;
  "webhook-timestamp": string;
} {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    "content-type": "application/json",
    "webhook-id": messageId,
    "webhook-signature": `v1,${signRecallPayload(secret, messageId, timestamp, payload)}`,
    "webhook-timestamp": timestamp,
  };
}

function signaturesMatch(expectedBase64: string, signatureHeader: string): boolean {
  const expected = Buffer.from(expectedBase64, "base64");
  for (const versioned of signatureHeader.split(" ")) {
    const comma = versioned.indexOf(",");
    if (comma <= 0) {
      continue;
    }
    const version = versioned.slice(0, comma);
    const signature = versioned.slice(comma + 1);
    if (version !== "v1" || !signature) {
      continue;
    }
    const received = Buffer.from(signature, "base64");
    if (
      received.length === expected.length &&
      timingSafeEqual(received, expected)
    ) {
      return true;
    }
  }
  return false;
}

// Recall signs the WebSocket upgrade with an empty payload:
// HMAC-SHA256 over "<id>.<timestamp>." using the workspace secret.
export function authorizeRecallVideoUpgrade(input: {
  headers: IncomingHttpHeaders | RecallHeaderMap;
  nowMs?: number;
  secret?: string;
}): RecallUpgradeDecision {
  const secret = input.secret ?? recallWorkspaceSecret();
  if (!secret) {
    return {
      ok: false,
      status: 503,
      message: "Service Unavailable",
    };
  }
  const headers = flattenHeaders(input.headers as IncomingHttpHeaders);
  const messageId = headers["webhook-id"] ?? headers["svix-id"];
  const timestamp = headers["webhook-timestamp"] ?? headers["svix-timestamp"];
  const signatureHeader =
    headers["webhook-signature"] ?? headers["svix-signature"];
  if (!(messageId && timestamp && signatureHeader)) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  const timestampSec = Number(timestamp);
  const nowSec = (input.nowMs ?? Date.now()) / 1000;
  if (
    !Number.isFinite(timestampSec) ||
    Math.abs(nowSec - timestampSec) > RECALL_TIMESTAMP_TOLERANCE_SEC
  ) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  const key = signingKey(secret);
  if (!key) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  const expected = createHmac("sha256", key)
    .update(`${messageId}.${timestamp}.`)
    .digest("base64");
  if (!signaturesMatch(expected, signatureHeader)) {
    return { ok: false, status: 401, message: "Unauthorized" };
  }
  return { ok: true };
}

export function rejectUpgrade(
  socket: Duplex,
  status: 401 | 503,
  message: string
): void {
  const body = message;
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
  socket.destroy();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function parseJsonFrame(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

// Kolu stores Recall's video_separate_png.data envelope. Webcam frames are
// dropped here so they never leave this process.
export function isScreensharePngEvent(payload: unknown): boolean {
  const root = asRecord(payload);
  if (root?.event !== "video_separate_png.data") {
    return false;
  }
  const data = asRecord(root.data);
  const inner = asRecord(data?.data);
  return inner?.type === "screenshare";
}

export function screenshareBotId(payload: unknown): string {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const bot = asRecord(data?.bot);
  return typeof bot?.id === "string" && bot.id ? bot.id : "default";
}

export class BotFrameThrottle {
  private readonly lastForwardedAt = new Map<string, number>();

  constructor(private readonly intervalMs: number) {}

  shouldForward(botId: string, nowMs: number): boolean {
    const previous = this.lastForwardedAt.get(botId);
    if (previous !== undefined && nowMs - previous < this.intervalMs) {
      return false;
    }
    this.lastForwardedAt.set(botId, nowMs);
    return true;
  }

  clear(): void {
    this.lastForwardedAt.clear();
  }

  get size(): number {
    return this.lastForwardedAt.size;
  }
}

export function recallVideoWebhookUrl(koluBaseUrl: string): string {
  return `${koluBaseUrl.replace(/\/$/, "")}/api/webhooks/recall/video`;
}

export async function forwardScreenshareFrame(input: {
  fetchImpl?: typeof fetch;
  koluBaseUrl: string;
  rawJson: string;
  secret: string;
  timeoutMs?: number;
}): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? RECALL_VIDEO_FORWARD_TIMEOUT_MS;
  const response = await fetchImpl(recallVideoWebhookUrl(input.koluBaseUrl), {
    body: input.rawJson,
    headers: recallWebhookHeaders(input.secret, input.rawJson),
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Kolu recall video webhook responded ${response.status}`);
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function handleRecallVideoSocket(
  socket: WebSocket,
  options: {
    fetchImpl?: typeof fetch;
    koluBaseUrl: string;
    secret: string;
    throttleMs?: number;
  }
): void {
  const throttle = new BotFrameThrottle(
    options.throttleMs ?? recallVideoThrottleMs()
  );

  socket.on("message", (raw, isBinary) => {
    if (isBinary) {
      return;
    }
    const text = raw.toString();
    const payload = parseJsonFrame(text);
    if (payload === undefined || !isScreensharePngEvent(payload)) {
      return;
    }
    const botId = screenshareBotId(payload);
    if (!throttle.shouldForward(botId, Date.now())) {
      return;
    }
    forwardScreenshareFrame({
      fetchImpl: options.fetchImpl,
      koluBaseUrl: options.koluBaseUrl,
      rawJson: text,
      secret: options.secret,
    }).catch((error: unknown) => {
      console.error("[recall-video] forward failed", errorName(error));
    });
  });

  const cleanup = () => {
    throttle.clear();
  };
  socket.on("close", cleanup);
  socket.on("error", (error) => {
    console.error("[recall-video] socket error", errorName(error));
  });
}
