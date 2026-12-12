# ZeroChat Telegram Worker

Cloudflare Worker for the Telegram MTProto userbot.

## Features
- MTProto Go/WASM runtime with JavaScript update callback.
- Durable Object session owner.
- Authenticated `POST /userbot/start` and `GET /userbot/status`.
- Private-message filtering for the configured target and deduplication.
- AI reply integration through Groq.

## Cloudflare configuration
Configure these Worker secrets before starting:
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
- `TELEGRAM_SESSION`
- `ADMIN_SECRET`
- `GROQ_API_KEY` (for AI replies; optional only if AI replies are disabled)

Never commit secrets or Telegram session strings.

## Build and deploy
```bash
npm install
npm test
npm run check
npm run deploy
```

The GitHub Actions workflow builds the patched WASM binary and validates the Wrangler bundle. A successful build does not by itself prove Telegram authentication; verify `/userbot/status` after configuring secrets.

## Runtime limitations
Cloudflare Workers do not provide an always-running process. Durable Object outbound connections may be interrupted; reconnect and Telegram update-difference recovery are needed for resilient long-running operation. Continuous, gap-free 24/7 operation is not guaranteed.
