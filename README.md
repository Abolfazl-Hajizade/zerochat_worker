# Qubo Telegram Bot Worker

Cloudflare Worker that receives Telegram Bot API webhooks and sends each incoming text message to Groq.

## Behavior
- Uses the Qubo Telegram bot token through the `TELEGRAM_BOT_TOKEN` Worker secret.
- Sends only the current incoming message to the AI; no conversation history or system prompt is included.
- Stores incoming user messages in the Worker Durable Object SQLite storage.
- Does not store AI-generated replies.
- Accepts messages from all Telegram users; there is no sender allowlist.
- Configures the Telegram webhook automatically through the Worker's scheduled trigger.

## Required Worker secrets
- `TELEGRAM_BOT_TOKEN`
- `GROQ_API_KEY`

Never commit bot tokens or API keys.

## Build and deploy
```bash
npm install
npm test
npm run check
npm run deploy
```
