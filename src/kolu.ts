// Everything that talks to the Kolu app or to Twilio's REST API, plus the
// request checks. Secrets come from the environment and are never logged.
import { createHmac, timingSafeEqual } from "node:crypto";

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set`);
  }
  return value;
}

const KOLU_URL = requireEnv("KOLU_BASE_URL").replace(/\/$/, "");
const SECRET = requireEnv("VOICE_BRIDGE_SECRET");

// Signature used for every call from this bridge to Kolu: HMAC-SHA256 over
// "<timestamp>.<body>". Kolu rejects requests older than five minutes.
export function sign(body: string, timestamp: string): string {
  return createHmac("sha256", SECRET).update(`${timestamp}.${body}`).digest("hex");
}

// Proves that a media connection belongs to a call this bridge resolved. Twilio does not
// sign WebSocket handshakes, so the stream URL carries this token, and the bridge checks
// it before accepting the connection. Domain-separated from the request signatures above.
export function mediaToken(callId: string): string {
  return createHmac("sha256", SECRET).update(`media:${callId}`).digest("hex");
}

export function isValidMediaToken(callId: string, token: string): boolean {
  const expected = Buffer.from(mediaToken(callId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// Returns null when Kolu answers 404 (for example, an unknown phone number).
export async function callKolu<T>(
  path: string,
  payload: unknown
): Promise<T | null> {
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const response = await fetch(`${KOLU_URL}/api/voice/bridge/${path}`, {
    body,
    headers: {
      "content-type": "application/json",
      "x-voice-signature": sign(body, timestamp),
      "x-voice-timestamp": timestamp,
    },
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Kolu ${path} responded ${response.status}`);
  }
  return (await response.json()) as T;
}

// Checks X-Twilio-Signature as Twilio defines it: HMAC-SHA1 of the full URL
// plus the sorted form parameters, keyed with the account's auth token.
export function isValidTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
  header: string
): boolean {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + (params[key] ?? ""), url);
  const expected = createHmac("sha1", authToken)
    .update(Buffer.from(data, "utf-8"))
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Updates a live call through Twilio's REST API. Used to transfer the call to
// the owner (TwiML) or to hang up (status completed).
export async function updateTwilioCall(
  call: { accountSid: string; authToken: string; callSid: string },
  change: { twiml: string } | { status: "completed" }
): Promise<void> {
  const form = new URLSearchParams();
  if ("twiml" in change) {
    form.set("Twiml", change.twiml);
  } else {
    form.set("Status", change.status);
  }
  const auth = Buffer.from(`${call.accountSid}:${call.authToken}`).toString("base64");
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${call.accountSid}/Calls/${call.callSid}.json`,
    {
      body: form,
      headers: { authorization: `Basic ${auth}` },
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    }
  );
  if (!response.ok) {
    throw new Error(`Twilio call update responded ${response.status}`);
  }
}
