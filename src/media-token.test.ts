import assert from "node:assert/strict";
import { describe, it } from "node:test";

// The bridge reads its secrets from the environment when it loads.
process.env.KOLU_BASE_URL ??= "https://kolu.example.test";
process.env.VOICE_BRIDGE_SECRET ??= "test-bridge-secret-long-enough-for-tests";

const { isValidMediaToken, mediaToken } = await import("./kolu.js");

describe("media connection token", () => {
  const callId = "3f9c0a52-1111-2222-3333-444455556666";

  it("accepts the token the bridge made for that call", () => {
    assert.equal(isValidMediaToken(callId, mediaToken(callId)), true);
  });

  it("refuses a token for a different call", () => {
    assert.equal(
      isValidMediaToken("3f9c0a52-aaaa-bbbb-cccc-ddddeeeeffff", mediaToken(callId)),
      false
    );
  });

  it("refuses a missing, malformed, or truncated token", () => {
    assert.equal(isValidMediaToken(callId, ""), false);
    assert.equal(isValidMediaToken(callId, "not-a-token"), false);
    assert.equal(isValidMediaToken(callId, mediaToken(callId).slice(0, 10)), false);
  });

  it("refuses a token with one character changed", () => {
    const token = mediaToken(callId);
    const flipped = `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
    assert.equal(isValidMediaToken(callId, flipped), false);
  });
});
