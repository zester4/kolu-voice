# Kolu voice bridge

A small always-on service for Railway. It connects a Twilio phone call to the
Deepgram Voice Agent and reports back to the Kolu app. Kolu holds the
businesses, numbers, agents and call logs. This service holds only the live
calls.

## Files

- `src/server.ts`: HTTP and WebSocket entry point. Serves `/twilio/voice`, `/media` and `/healthz`.
- `src/session.ts`: relays audio between Twilio and Deepgram, runs the agent's functions, saves the transcript.
- `src/kolu.ts`: signed requests to Kolu, Twilio signature check, Twilio call updates.

## Environment variables

| Name | Value |
|---|---|
| `PUBLIC_BASE_URL` | This service's public address, for example `https://voice.example.com`. Twilio signatures are checked against it, so it must match the address Twilio calls. |
| `KOLU_BASE_URL` | The Kolu app's address, for example `https://kolu.example.com` (no trailing slash). |
| `VOICE_BRIDGE_SECRET` | The same long random string as in Kolu's `VOICE_BRIDGE_SECRET`. |
| `DEEPGRAM_API_KEY` | Deepgram API key. |
| `PORT` | Set by Railway. Leave it alone. |

## Railway setup

1. Create a new service from this folder (or from a repo that contains it).
2. Build command: `npm install && npm run build`
3. Start command: `npm start`
4. Health check path: `/healthz`
5. Replicas: one or more. Pending calls are no longer held in memory: the bridge claims each call from Kolu when its media stream opens. Each live call still runs on the instance that took it.
6. Networking: generate a public domain. Put that address in `PUBLIC_BASE_URL`.
7. Add the four variables above and deploy.

## How a call flows

- Inbound: Twilio sends the call to `POST /twilio/voice`. The bridge asks Kolu to resolve the dialled number, checks Twilio's signature with the subaccount's token, and returns TwiML that opens `/media`.
- Outbound: Kolu places the call through Twilio and points it at `/twilio/voice?callId=...`. The same path follows.
- The media stream starts with the `callId`. The bridge asks Kolu to claim that call once (`/api/voice/bridge/claim`), opens the Deepgram agent with the settings Kolu sent, and relays audio both ways.
- Barge-in: when the caller talks over the agent, the bridge clears Twilio's audio buffer.
- Functions the agent can call: `take_message` (saved in Kolu), `transfer_to_owner` (Twilio dials the owner's number), `end_call` (Twilio hangs up). The last two are marked `defer_until_eot`, so they run only once the caller has finished speaking.
- Transcript turns are sent to Kolu every few seconds, and a final report is sent when the call ends.

## Calls from this bridge to Kolu

All requests are JSON `POST`s to `KOLU_BASE_URL/api/voice/bridge/<name>`. Each carries `x-voice-timestamp` (ms) and `x-voice-signature` (hex HMAC-SHA256 of `<timestamp>.<body>` with `VOICE_BRIDGE_SECRET`).

- `resolve`: `{ callId }` or `{ callSid, direction, from, to }` → `{ callId, accountSid, authToken, config }` or 404
- `tool`: `{ callId, name, arguments }` → `{ message }`
- `turns`: `{ callId, turns: [{ role, text, at }] }`
- `end`: `{ callId, durationSeconds, endedReason }`

## Not tested here

This code compiles and the Twilio signature check passes Twilio's documented sample. It has not yet placed a live call. Run one test call after deploying, then check the call log in Kolu.
