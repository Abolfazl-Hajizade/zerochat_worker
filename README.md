# ZeroChat Telegram Worker

Cloudflare Worker for the Telegram MTProto userbot. Source is maintained in this repository.

## Setup

Configure the secrets listed in `wrangler.toml` comments using Wrangler secrets. Never commit credentials or session strings.

Deploy with `npx wrangler deploy` after configuring the Durable Object binding and secrets.


