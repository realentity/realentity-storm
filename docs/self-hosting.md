# Self-hosting Storm

Storm runs on one machine of yours with Docker: a Linux server, a home server or a VM. It is built to stay **off the
Internet**: the app is reached over a private network or a VPN, and only Telegram and webhooks (if you use them)
come in from outside, through a separate hooks-only site.

```
browser ── HTTPS (you provide) ──► 127.0.0.1:7100  web (Caddy) ─► api ─┐
Telegram, webhooks ── (optional) ─► 127.0.0.1:7101  POST /hooks/* only ─┘   worker ── PostgreSQL (yours)
```

- `web` (Caddy) serves the web app and passes `/api` (REST and the live events WebSocket) to `api`. It is the only
  container with ports, both on `127.0.0.1`: **7100** the app, **7101** the hooks-only site.
- `api` and `worker` (NestJS) use a PostgreSQL of yours (`DATABASE_URL`); `migrate` runs the migrations and the seed
  before they start. The worker runs the pipelines, with a real Chromium for browser steps.
- All of them (except the one-off `migrate`): read-only file systems, no Linux capabilities, memory limits, `restart: unless-stopped`.
  The api and the worker run under tini (`init: true`) and shut down only on a stop (SIGINT, SIGTERM): a crash, out of
  memory say, ends them and Docker starts them again; as the container's first process, Node hung instead.
- Nothing is sent without **Act** in the inbox, or a pipeline you saved and switched on.

Everything below goes through [`docker/storm`](../docker/storm), a wrapper around `docker compose` that reads the
repository's `.env`. For development without Docker, see [design.md](design.md) §15.

## Requirements

- Docker with Compose v2, about 4 GB of free memory (the worker may use up to 2 GB with the browser) and 5 GB of disk.
- **PostgreSQL 17 with the `vector` (pgvector) and `citext` extensions.** A native one on the host, a managed one,
  or the container in [`docker/compose.local.yml`](../docker/compose.local.yml) (`STORM_LOCAL=1`).
- A way to reach the app over HTTPS: [Tailscale](https://tailscale.com/) (`tailscale serve`), a reverse proxy with a
  certificate, or a VPN. The live updates and the session cookie need HTTPS outside `localhost`.
- A **Claude API key** (<https://platform.claude.com/settings/keys>) for the LLM steps and the builder, or **models on
  your own hardware** instead (Ollama or another OpenAI-compatible server), for every task or only some. Both are set
  up in **Settings → AI**, not in `.env`: [local-models.md](local-models.md).
- Optional: a Telegram bot, an IMAP/SMTP mailbox, Google Calendar and Drive, embeddings for drafts and topics (OpenAI,
  or a model on your own server, also in Settings → AI).

## 1. Database

Create a database and a user that owns it, then the two extensions (they need a superuser; the migrations only check
that they exist):

```bash
sudo -u postgres createuser --pwprompt storm
sudo -u postgres createdb -O storm storm
sudo -u postgres psql -d storm -c 'CREATE EXTENSION IF NOT EXISTS vector;' -c 'CREATE EXTENSION IF NOT EXISTS citext;'
```

The containers reach a PostgreSQL on the host as `host.docker.internal`; allow the Docker networks in `pg_hba.conf`
and `listen_addresses`.

**No PostgreSQL?** Use the container: put `STORM_LOCAL=1` in front of every `./docker/storm` command below (or export
it), and keep `.env.example`'s `DATABASE_URL=postgresql://aime:aime@postgres:5432/aime`. Change its password in
`compose.local.yml` for anything but a test.

## 2. Code and `.env`

```bash
git clone https://github.com/realentity/realentity-storm.git
cd realentity-storm
cp .env.example .env && chmod 600 .env
openssl rand -hex 32          # ENCRYPTION_KEY
```

Set at least (no spaces around `=`):

```
NODE_ENV=production
DATABASE_URL=postgresql://storm:THE_PASSWORD@host.docker.internal:5432/storm
ENCRYPTION_KEY=the 64 characters from openssl
APP_ORIGIN=https://storm.example.com
APP_ADMIN_EMAIL=you@example.com
TZ=Europe/London
```

- `ENCRYPTION_KEY` encrypts every stored credential. **Keep a copy outside the server** (a password manager): without
  it no credential opens, also not from a backup.
- `APP_ORIGIN`: exactly the address you open in the browser, without a trailing `/`. The live updates accept only this
  origin.
- `TZ`: your time zone (empty: UTC). Schedules without a `tz` of their own, the morning brief, the weekly review and
  the system jobs follow it.
- The rest of `.env.example` can stay as it is: the containers set `API_HOST`, `API_PORT` and the file folders
  themselves.
- **No AI keys here.** Claude, OpenAI and models on your own hardware are set up after the first sign-in, in
  **Settings → AI → Model servers** (an API key, or a server's address), with the model per task, the embeddings and the
  monthly budget. Keys there are sealed with `ENCRYPTION_KEY`, and saving one asks for your authenticator code again.
  Ollama and how the containers reach it: [local-models.md](local-models.md).

**Files.** Run artifacts (screenshots, traces, downloads) and your documents (CVs, letters that forms attach; the files
and images on your Apps' data items, under `documents/app-files`) live in
`STORM_DATA_DIR` (empty: the repository's `data/`). The folders must exist and belong to uid 1000; the containers
refuse to start without them, so nothing lands elsewhere if a disk isn't mounted:

```bash
mkdir -p data/artifacts data/documents/app-files && sudo chown -R 1000:1000 data     # or under your STORM_DATA_DIR
```

**The login** (one user: a password and an authenticator code). This builds the images the first time (a few
minutes), asks for a password and prints two lines and a QR code:

```bash
./docker/storm run --rm --no-deps api node dist/tools/auth-setup.js
```

Scan the QR code with an authenticator app, and paste both lines into `.env` **as printed**:
`APP_ADMIN_PASSWORD_HASH='$argon2id$…'` keeps its single quotes (without them Compose reads the `$` parts as
variables), and `APP_TOTP_SECRET=…`.

## 3. Start

```bash
./docker/storm up
```

`ps` at the end must show `api` and `worker` **healthy** and `web` **Up**; `migrate` exits after `All migrations have
been successfully applied` (`./docker/storm logs migrate`). `curl -s http://127.0.0.1:7100/api/health` answers
`{"status":"ok","worker":"up"}`.

## 4. HTTPS in front of the app

The app listens on `127.0.0.1:7100` only. Publish it to yourself, not to the Internet:

- **Tailscale:** `sudo tailscale serve --bg --https=8100 7100`; `tailscale serve status` must say `(tailnet only)`.
  `APP_ORIGIN=https://<machine>.<tailnet>.ts.net:8100`.
- **A reverse proxy** (Caddy, nginx, Traefik) on a private network or behind a VPN, with a certificate, forwarding
  everything (WebSockets included) to `127.0.0.1:7100`. A save of an App with a lot of data may take up to 10 minutes:
  let a request wait as long (nginx: `proxy_read_timeout 600s;`). If the proxy gives up sooner, the browser shows an
  error while the save goes on: reload the App to see whether it was saved before you try again.

Open `APP_ORIGIN`, sign in. The dot at the top right turns **green** when the live updates are connected.

The public API (`/api/v1`) and MCP (`/api/mcp`) for scripts and AI clients (M81, [api.md](api.md)) are on the same
address, so they are as private as the app: a program reaches them over your private network or VPN, with an access
token from **Settings → Access tokens**. The hooks-only site (below) doesn't pass them. Your proxy must pass the
`Authorization` header (all the ones above do); a call that carries an `Origin` (a web page's) is refused.

## 5. Webhooks and Telegram (optional)

Telegram's bot commands and buttons, and pipelines with `trigger: { webhook: … }`, need calls **from the Internet**.
They go to the **hooks-only site** on `127.0.0.1:7101`: it passes `POST /hooks/*` to the api and answers 404 to
everything else, the app included. Each call carries its own secret, which the api checks: Telegram's secret header
and your user id, a webhook's token or HMAC signature (the worker checks the signature), a 64 KB limit, and
throttling.

Make `https://<public host>/hooks/*` reach `127.0.0.1:7101/hooks/*`, by whatever you trust:

- **A tunnel** (Cloudflare Tunnel, Tailscale Funnel, ngrok) pointing at `http://127.0.0.1:7101`.
- **A reverse proxy** on the Internet that forwards only `POST /hooks/` to the hooks site (over a VPN if it runs on
  another machine).
- **A gateway of your own** that checks paths and secrets before forwarding (defence in depth): forward to
  `/hooks/telegram`, `/hooks/telegram/<bot id>` (an App bot's, below) and `/hooks/<webhook id>` and nothing else.

Then in **Settings → Telegram** (nothing goes in `.env`; no restart):

1. **Hooks address**: what callers use, e.g. `https://hooks.example.com/hooks`. A pipeline's webhook is it +
   `/<webhook id>`, the bot's it + `/telegram` (a gateway may map its own prefix).
2. **The Storm bot → Set up**: the bot's token from @BotFather, your Telegram user id, and the webhook secret:
   **Paste** the one your gateway checks, or **Generate** one (shown once; Storm keeps only its hash). Tick **Register
   the webhook with Telegram** and give the address Telegram posts to: Storm calls `setWebhook` with the secret
   (commands and buttons only, `max_connections=2`, pending updates dropped). The code from your authenticator app
   is asked for again.

`/status` to the bot answers; **Test** on the card checks the token and sends a message to your chat. Without the
webhook the bot still **sends** (notifications work), but commands and buttons don't. Everything the bot does:
[telegram.md](telegram.md).

**Bots for Apps** (optional, **Settings → Telegram → Bots for Apps**): a bot of its own for an App or two, so their
chat stays apart from the Storm bot's (docs: [telegram.md](telegram.md) §1.1). It uses the Storm bot's chat and **the
same webhook secret**; only its address differs: `<hooks address>/telegram/<bot id>` (Storm registers it at the Storm
bot's registered address + `/<bot id>` unless you give another). Storm keeps only the secret's hash, so paste it when
you register an App bot; a new secret for the Storm bot registers the App bots again. The hooks-only site passes these
addresses; a gateway that checks paths must pass them too.

A bot has one webhook: a second Storm (a test one) needs a bot of its own. With the same bot, its buttons go to the
first one's address, and **Register** on the second takes the first one's commands and buttons away.

**Webhooks:** a pipeline page creates the address (the hooks address + `/<id>`) and a secret, shown once and rotatable.

| If | Fix |
|---|---|
| The bot is silent though calls arrive | the chat id in Settings → Telegram isn't your user id: Storm ignores anyone else without a word |
| `404` from `/hooks/telegram` | the webhook secret saved in Settings differs from the `secret_token` the webhook was registered with, or the bot is switched off: save the secret again with **Register** ticked |
| `404` from `/hooks/telegram/<bot id>` | the same, for an App bot; or that bot is switched off or removed, or the Storm bot is off (App bots answer only while it is on) |
| A webhook gets `202` but no run starts | the worker's log: `wrong or missing signature` (**New secret** replaced it), or the pipeline isn't enabled |

## 6. Features that need setup

| Feature | What to do |
|---|---|
| **Mail** (`email.*` steps) | **Settings → Email → Add**: the address and its password (for Gmail an [app password](https://myaccount.google.com/apppasswords)), Gmail's servers or your own (IMAP and SMTP over TLS). Several are fine; one is the default. Then `./docker/storm check` says its password opens with this key |
| **Live browser** (watch and take over browser steps) | `printf 'VNC_PASSWORD=%s\nVNC_VIEW_PASSWORD=%s\n' "$(openssl rand -base64 6)" "$(openssl rand -base64 6)" >> .env`, then `./docker/storm up --force-recreate`. The view goes through the app's `/vnc` (signed in), never a port of its own. A pipeline whose `browser.open` step is headed tests it |
| **Google Calendar and Drive** (`calendar.*` steps, topics' Drive folders) | [google-setup.md](google-setup.md): an OAuth client, saved in **Settings → Google → OAuth client**, then **Connect Google** (several are fine; one is the default) |
| **Drafts with examples**, topics by meaning | **Settings → AI → Embeddings**: a model server (OpenAI with its key, or `bge-m3` on Ollama) and its model. It embeds the emails you replied to, so new drafts get your most similar approved replies as examples; and your topics' document passages and facts, so a draft gets the ones closest to the email in meaning, in any language ([topics.md](topics.md)). That text then also goes to that server. Off, examples are left out and topics match by words |
| **Documents** (forms attach a CV) | **Profile → Documents**; they live in `STORM_DATA_DIR/documents` |
| **Health reports** | below |

**First pipelines:** **Apps → Examples** installs ready-made ones (each with a checklist of what it needs); or
**Pipelines → New pipeline** and paste one from [examples/](../examples/), **Check**, **Dry run**, **Save**, then switch
it on. The builder (describe what you want) makes new ones.

| If | Fix |
|---|---|
| `migrate` fails with `permission denied to create extension` | the extensions in step 1, as the superuser |
| `migrate` fails with `P1001` / `Can't reach database server` | the `DATABASE_URL` host (`host.docker.internal` for the host's PostgreSQL) and `pg_hba.conf` |
| `bind source path does not exist` | create `artifacts/`, `documents/` and `documents/app-files/` under `STORM_DATA_DIR` (step 2) |
| `api` restarts, log says `Invalid environment (.env)` | the listed key; the error names keys, never values |
| Login says the password or code is wrong although it is right | `APP_ADMIN_PASSWORD_HASH` lost its single quotes; fix `.env`, `./docker/storm up` |
| The dot stays red | `APP_ORIGIN` must be exactly the address in the browser |
| `EACCES` under `/data/artifacts` or `/data/documents` | the folders must belong to uid 1000 |
| A `file.keep` step: `ENOENT … mkdir '/data/documents/app-files'` | `documents/app-files/` is missing, so the worker has only the read-only documents folder: create it (step 2) and `./docker/storm up` |
| A run's mail step fails with `AUTHENTICATIONFAILED` | the email account's password in **Settings → Email** (an app password for Gmail) and its IMAP and SMTP servers |
| A `fetch` step: `resolves to a private or local address` | by design: `http.fetch` never reads the LAN, the tailnet or the host |

## 7. Updates

```bash
git pull --ff-only && ./docker/storm up && ./docker/storm check
```

- Before an update with database changes, a dump of the moment: `pg_dump -Fc -f before-update.dump <database>`.
- A run in progress continues after the restart: the interrupted step runs again (an interrupted LLM call is paid
  twice). An interrupted **send** is never repeated: it fails and shows on the run.
- After a `.env` change: `./docker/storm up --force-recreate`.
- **Once, from 0.7.0 to 0.8.0:** a new database. 0.8.0's migrations are one, made new, so a 0.7.0 database (and a
  dump of one) isn't brought up to date: `./docker/storm stop`, a dump to keep if you want one, then drop the database
  and create it again as in [step 1](#1-database), with its two extensions; then `git pull --ff-only`,
  `./docker/storm up` and set up Settings again. `.env` stays as it is. The old run and App files that no row names
  are deleted by the nightly maintenance once a day old.
- **Once, updating to a version with M72:** the api and the worker go together. Don't save an App until both are the
  new version: the old worker doesn't wait for a save of the App, so it could write by the App as it was before.
  The same when going back to an older version.
- **A new encryption key:** add `ENCRYPTION_KEY_V2` (then `_V3`, …) to `.env`, set `ENCRYPTION_KEY_VERSION=2`,
  `./docker/storm up --force-recreate`, then `./docker/storm rotate`: every secret's data key moves to the new version
  without any value being decrypted. Keep the old key as long as backups made before it exist.
- **Once, after updating to a version with M64** (the api seals to a public key, [design.md §7](design.md)):
  `./docker/storm rotate` moves the secrets saved before it to the public key. They open either way; it only means
  nothing is left wrapped the old way.

## 8. Backups and restore

- **Database:** a nightly `pg_dump -Fc` of the database, named `<database>-YYYY-MM-DD.dump`, in a folder you also copy
  off the machine.
- **Files:** `.env`, and `STORM_DATA_DIR/documents` (with your Apps' files and images). The artifacts are working files (deleted after
  the days set in Settings → Runs & browser, 90 by default); the runs themselves are in the database.
- **`ENCRYPTION_KEY`:** a backup with `.env` holds the key next to the data; treat it as sensitive. Keep the key's own
  copy elsewhere: it is what restores the credentials on a new machine.

### Restore test

For a PostgreSQL on the same host (it uses `sudo -u postgres`), with `STORM_DUMPS` (the dump folder) in `.env`:

```bash
sudo ./docker/storm restore-test            # or: ... restore-test /path/to/<database>-YYYY-MM-DD.dump
```

It restores the newest dump into `storm_restore_test`, compares the counts with the live database, opens every
credential with the key in `.env`, drops the test database, and reports the result to Storm (below). It fails
when the restore fails, a table is missing or empty, a credential doesn't open, or the newest dump is more than 2 days
old. Run it monthly from a systemd timer or cron.

### Real restore

```bash
./docker/storm stop
sudo -u postgres dropdb --if-exists --force storm && sudo -u postgres createdb -O storm storm
sudo -u postgres psql -d storm -c 'CREATE EXTENSION vector;' -c 'CREATE EXTENSION citext;'
sudo cat /path/to/storm-YYYY-MM-DD.dump | sudo -u postgres pg_restore -d storm --no-owner --no-comments --role=storm --exit-on-error
./docker/storm up && ./docker/storm check
```

`ENCRYPTION_KEY` must be the one from when the dump was made. The migrations bring an older dump up to date on `up`;
not one from before the migrations were made one (`00000000000000_init`, after 0.7.0): such an install starts with a
new database.

### Health reports

The host's own jobs (the backup, the restore test, a disk check) can report to Storm, which shows them on the
**Health** page and alerts on Telegram once per problem, and when a report stops coming:

```bash
echo "HEALTH_REPORT_TOKEN=$(openssl rand -hex 32)" >> .env && ./docker/storm up
# from a job on the host:
curl -s -X POST -H "x-storm-health-token: $HEALTH_REPORT_TOKEN" -H 'content-type: application/json' \
  --data '{"name":"backup","ok":true,"detail":"storm-2026-11-08.dump, 41 MB","maxAgeHours":26}' \
  http://127.0.0.1:7101/hooks/health
```

`maxAgeHours`: how long until a missing report counts as a problem. A wrong token gets a 404. `./docker/storm
restore-test` reports the same way; when Storm can't be reached (or the token isn't set), it prints the result and
fails, so the timer's journal or cron's mail has it. The alerts go through the Storm bot of Settings → Telegram.

### Self-check

The **Health** page's **Self-check** says whether Storm is set up right and can reach what it needs. The worker checks
every 6 hours and when it starts (so an update is checked by itself); **Check now** asks it at once. Each row says
what it found and, when it isn't ok, what to do, with a link to where the thing is set up:

| Row | What is checked | When it isn't ok |
|---|---|---|
| Version and database | the database has this version's migrations | `./docker/storm up` runs them; `./docker/storm logs migrate` says why one failed |
| Time | `TZ` is a time zone; the database's clock and the worker's agree | set `TZ` in `.env`; the server's clock (NTP) |
| Data folders | the run files and App files take a file; the documents can be read (the worker only reads them) | the folders of `STORM_DATA_DIR`, owned by uid 1000 ([step 2](#2-code-and-env)) |
| Queue, Schedules | no job failed in the last day or waits for a worker; the schedules are set | History; `./docker/storm logs worker`; `./docker/storm restart worker` sets the schedules again |
| Secrets | every credential, email and Google account and encrypted field opens with `ENCRYPTION_KEY` | the key they were saved with (as `./docker/storm check`) |
| Model: … | the key or the server answers with its models (no tokens spent); the default and embeddings models are offered | Settings → AI |
| Telegram | the bot's token works; Telegram sends the updates to this Storm, and delivered the last ones (a webhook registered outside Storm, by a gateway's deploy say, is reported as such) | Settings → Telegram; Storm reachable from the internet at the webhook's address |
| Telegram: @… | the same for each App bot that is on, at its own address | Settings → Telegram → Bots for Apps |
| Google: … | the account's token refreshes | Settings → Google: connect it again |
| Email: … | it signs in to IMAP and SMTP (nothing is read or sent) | Settings → Email: the app password, the servers |
| Database: … | the credential connects, read-only (`SELECT 1`) | Credentials: its connection URL and allowed hosts |

Only what is set up has a row. A ❌ is told on the Storm bot once; a ⚠️ (worth a look) only shows on the page. Not
checked: the disk's free space (the host's disk check above), and what the pipelines do (History).

## Checks

| Check | How | Expected |
|---|---|---|
| Running | `./docker/storm ps`; `curl -s http://127.0.0.1:7100/api/health` | `api`, `worker` healthy; `{"status":"ok","worker":"up"}` |
| No open ports | `sudo ss -tlnp \| grep -E ':7100\|:7101'`; from another machine, `nmap -Pn -p 7100,7101 <host>` | both only on `127.0.0.1`; closed from outside |
| Restart mid-run | start a run with an LLM step, `./docker/storm restart worker` while it runs | the run continues and ends *done* |
| Worker alert | `./docker/storm stop worker`, wait 4 minutes, `./docker/storm start worker` | Telegram: "the worker is down", then "the worker is back" |
| Set up right | **Health → Self-check → Check now** | every row ok, or what to do |

## Logs

`./docker/storm logs -f --tail 100 worker` (or `api`, `web`, `migrate`). Email text, payloads and secrets are never
logged.
