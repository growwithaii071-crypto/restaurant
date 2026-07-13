# Heart of Foodies — Voice Agent

A phone-based ordering, takeaway, and table-booking assistant for a UK restaurant. Answers inbound calls, places outbound callbacks, takes orders/bookings against a Google Sheet menu, charges via Stripe, texts confirmations, and prints invoices — all running on Cloudflare Workers.

## Stack

- **Cloudflare Workers** — application runtime (`worker/index.js`)
- **Cloudflare D1** — orders, call logs, live call state
- **Cloudflare KV** — Google OAuth token cache, menu cache
- **Twilio** — inbound/outbound voice calls + SMS
- **OpenAI** (`gpt-4o-mini`) — conversation + function calling
- **Stripe** — payment links
- **Google Sheets API** — menu source, Operations log, outbound-call trigger sheet
- **PrintNode** — invoice printing

## Prerequisites

- Node.js and npm
- A Cloudflare account with `wrangler` (`npm install -g wrangler` or use the local devDependency via `npx wrangler`)
- Accounts/API access for: Twilio, OpenAI, Stripe, PrintNode, and a Google Cloud service account with Sheets API access

## Setup

1. **Install dependencies**
   ```
   npm install
   ```

2. **Log in to Cloudflare**
   ```
   npx wrangler login
   ```

3. **Create the D1 database** (if not already created — the one in `wrangler.jsonc` already exists for this project)
   ```
   npx wrangler d1 create heartoffoodies-db
   ```
   Update `database_id` in `wrangler.jsonc` if you create a new one, then apply the schema:
   ```
   npm run db:init:remote
   ```
   ⚠️ `schema.sql` starts with `DROP TABLE IF EXISTS` for several tables — only run this against a fresh database, not one with live order data. To add new tables without touching existing data, apply just the new `CREATE TABLE` statements directly instead of re-running the whole file.

4. **Create the KV namespace** (if not already created)
   ```
   npx wrangler kv namespace create CALL_STATE
   ```
   Update the `id` under `kv_namespaces` in `wrangler.jsonc`.

5. **Set secrets** (never committed — stored encrypted in Cloudflare)
   ```
   npx wrangler secret put TWILIO_ACCOUNT_SID
   npx wrangler secret put TWILIO_AUTH_TOKEN
   npx wrangler secret put TWILIO_PHONE_NUMBER
   npx wrangler secret put OPENAI_API_KEY
   npx wrangler secret put STRIPE_SECRET_KEY
   npx wrangler secret put PRINTNODE_API_KEY
   npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
   npx wrangler secret put GOOGLE_PRIVATE_KEY
   npx wrangler secret put INTERNAL_API_KEY
   ```
   - `GOOGLE_PRIVATE_KEY` is the full PEM key (including `-----BEGIN PRIVATE KEY-----`/`-----END-----` lines) from your Google service account's JSON key file.
   - `GOOGLE_SERVICE_ACCOUNT_EMAIL` is that same key file's `client_email`. Share your Menu, Operations, and outbound-call trigger Google Sheets with this email (Editor access) — the Worker authenticates as this service account, not as any individual user.
   - `INTERNAL_API_KEY` is your own arbitrary secret string; required as the `X-API-Key` header on `/api/call/outbound` and the `/debug/*` endpoints.

6. **Update `vars` in `wrangler.jsonc`** with your own Sheet IDs, printer ID, and worker URL.

7. **Deploy**
   ```
   npm run deploy
   ```

8. **Point your Twilio number's webhooks at the deployed Worker**, in Twilio Console → Phone Numbers → Manage → Active Numbers:
   - Voice, "A call comes in": `https://<your-worker>.workers.dev/twilio/answer` (HTTP POST)
   - Call status changes: `https://<your-worker>.workers.dev/twilio/status` (HTTP POST)

9. **Enable SMS for your target countries** in Twilio Console → Messaging → Settings → Geographic Permissions — SMS silently fails per-country until explicitly enabled here.

## Development

```
npm run dev            # local dev server (wrangler dev)
npm run tail            # stream live production logs
npm run db:init         # apply schema.sql to local D1
npm run db:init:remote  # apply schema.sql to remote D1 (see warning above)
```

## Outbound calling via Google Sheet

A separate Google Sheet can trigger outbound calls: add a row with Name / Phone (digits + country code, no `+`) / Reason, then set Status to `Start`. A Cloudflare Cron job polls it every minute, places the call, and writes back `Calling` → `Completed`/`Failed: <reason>` automatically.

## Notes

- `/debug/sms` and `/debug/sheet` are temporary diagnostic endpoints gated behind `INTERNAL_API_KEY` — remove them once no longer needed.
- Any voice change (the `VOICE` constant in `worker/index.js`) should be verified with a real phone call before considering it final — some Google TTS voice tiers aren't supported on every Twilio account, and an unsupported voice fails as Twilio's generic "an application error has occurred," not a clear error.
