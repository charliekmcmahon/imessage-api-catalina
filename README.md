# imessage-api-catalina

A small local-network REST + SSE API for iMessage on macOS Catalina (10.15)
and newer. It reads `~/Library/Messages/chat.db` directly (read-only) and
sends messages by driving Messages.app with `osascript`. Designed to front a
single-recipient personal chatbot — strict allowlist, rate limits, dedupe,
send jitter, optional quiet hours.

This is the macOS-specific half of a bot stack. Pair it with a separate
"brain" service (e.g. an LLM client) that talks to it over HTTP. The
reference client is [`atlas`][atlas] — a Gemini-powered chatbot that
subscribes to `/events` for inbound messages and sends replies via `/send`.

[atlas]: https://github.com/charliekmcmahon/atlas

```
┌──────────────┐   POST /send   ┌────────────────────────┐  osascript    ┌──────────────┐
│  your bot    │ ─────────────► │  imessage-api-catalina │ ────────────► │ Messages.app │
│  (any host)  │ ◄───────────── │  (this; bearer auth)   │ ◄──────────── │   chat.db    │
│              │   GET /events  │                        │   read-only   │              │
└──────────────┘   (SSE)        └────────────────────────┘               └──────────────┘
```

## Why "catalina"?

The Mac mini I run this on is on macOS Catalina, so the project was scoped
to what works there:

- **Read path**: `better-sqlite3` against `chat.db` (read-only, query_only),
  schema-introspected so we never `SELECT` a column the OS doesn't have.
  Catalina stores message dates in nanoseconds since the Apple epoch
  (2001-01-01 UTC) — handled.
- **Write path**: `osascript` driving `Messages.app`. Message text goes via
  a temp file so arbitrary user input doesn't have to round-trip through
  nested AppleScript quoting.
- **Native deps**: avoids anything that ships only macOS-12+ prebuilt
  binaries (no esbuild, no Sharp, etc).

It will work fine on Big Sur / Monterey / Ventura / Sonoma too — those Macs
just happen to have other options. If you're on Catalina, this is the option.

## Endpoints

All endpoints require `Authorization: Bearer <API_KEY>`.

| method | path                | purpose                                                 |
| ------ | ------------------- | ------------------------------------------------------- |
| GET    | `/health`           | Status, allowlist, current rate-limit budget            |
| POST   | `/send`             | `{ to, text }` — safety-checked send via Messages.app   |
| GET    | `/messages`         | Query `chat.db` with filters                            |
| GET    | `/events`           | SSE stream — `inbound` / `outbound` / `ping` events     |
| POST   | `/debug/broadcast`  | Push a synthetic event to all SSE subscribers           |

### `POST /send`

```json
{ "to": "+61412345678", "text": "hello" }
```

Returns `202 Accepted` with `{ ok: true, to, length, jitterMs }`. The send
is rejected with `400` or `429` if the recipient isn't on the allowlist, the
text is empty/oversized, the same text was sent within the dedupe window,
quiet hours are active, or any rate-limit bucket is full.

### `GET /messages`

Query parameters (all optional):

```
participant=<phone-or-email>   chatId=<chat guid>
isFromMe=true|false
sinceISO=<RFC3339>             beforeISO=<RFC3339>
limit=<1..500, default 50>     offset=<int, default 0>
excludeReactions=true|false    (default true)
```

### `GET /events` (SSE)

Emits these event types:

- `hello` — sent once on connect
- `ping` — every 25s, contains a timestamp
- `inbound` — message from the allowlisted contact
- `outbound` — message *we* sent (lets the bot keep its transcript continuous)
- `debug` — only from `POST /debug/broadcast`

Each event payload (except `ping`) is the full message object — see
[`src/imessage.js`](src/imessage.js) `rowToMessage` for the shape.

## Setup

Requires Node.js 20+, macOS Catalina+, and Messages.app signed in.

```bash
git clone <this repo>
cd imessage-api-catalina
npm install
cp .env.example .env
$EDITOR .env
npm start
```

You also need to grant **Full Disk Access** to your terminal (and to whatever
launches this on boot) so it can read `~/Library/Messages/chat.db`. Without
it, you'll get `SQLITE_CANTOPEN` on startup.

`System Settings → Privacy & Security → Full Disk Access → +`

## Configuration

See [`.env.example`](.env.example) for the complete list. The most important
keys:

| key                   | purpose                                                  |
| --------------------- | -------------------------------------------------------- |
| `API_KEY`             | Bearer token. Generate with `openssl rand -hex 32`.      |
| `ALLOWED_RECIPIENTS`  | Comma-separated E.164 numbers `/send` may target         |
| `AGENT_PHONE` / `AGENT_APPLE_ID` | Identity of the Mac running this (informational) |
| `SEND_PER_MINUTE/HOUR/DAY` | Sliding-window rate budgets                          |
| `SEND_JITTER_MIN_MS / MAX_MS` | Random delay before each send                    |
| `DEDUPE_WINDOW_MS`    | Reject identical text to same recipient within window    |
| `QUIET_HOURS_START / END` | Allowed-send window (HH:MM 24h, both or neither)     |
| `WATCH_POLL_MS`       | How often to poll `chat.db` for new messages             |
| `CHAT_DB_PATH`        | Override for `~/Library/Messages/chat.db`                |

## Safety layer

Every `/send` runs through, in order:

1. **Shape check** — non-empty string, ≤ `MAX_MESSAGE_LENGTH`
2. **Allowlist check** — recipient must be in `ALLOWED_RECIPIENTS`
3. **Quiet hours check** — only when configured
4. **Rate-limit check** — per-minute, per-hour, per-day sliding windows
5. **Dedupe check** — reject identical text to same recipient within window
6. **Jitter** — random sleep inside `[SEND_JITTER_MIN_MS, SEND_JITTER_MAX_MS]`
7. **AppleScript send**

Rate-limit budgets are recorded *before* the AppleScript runs, so retries on
transient send failures don't bypass the limit. Errors come back as
structured JSON with a stable `error` code (`recipient_not_allowed`,
`rate_limited`, `quiet_hours`, `duplicate_message`, `text_too_long`,
`empty_text`, `validation_failed`).

## Watcher

On startup we record `MAX(ROWID)` from the `message` table and only emit
events for new rows from there. So restarts don't replay history. The poller
runs every `WATCH_POLL_MS` (default 1500 ms) — responsive without churning.

Only messages whose `handle.id` matches `ALLOWED_RECIPIENTS` are surfaced as
events; everything else stays in chat.db, ignored. (The full table is still
queryable via `/messages` if you want it.)

## Testing the API

A Postman collection lives in [`postman/`](postman). Set the env vars
`HOST`, `PORT`, `API_KEY` and you can hit every endpoint.

Or with curl:

```bash
# Health
curl -s -H "Authorization: Bearer $API_KEY" http://localhost:8787/health | jq

# Send
curl -s -X POST http://localhost:8787/send \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"to":"+61412345678","text":"hi from curl"}'

# Stream events (Ctrl+C to stop)
curl -N -H "Authorization: Bearer $API_KEY" http://localhost:8787/events
```

## Running it on boot

The simplest option is a launchd plist that runs `npm start` in this
directory. The process is supervisor-friendly — SIGINT/SIGTERM trigger a
clean shutdown that closes the DB and stops the watcher.

## Clients

- [`atlas`][atlas] — Gemini-powered chatbot that uses this API.

## License

MIT.
