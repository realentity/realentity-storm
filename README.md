# RealEntity Storm

<img src="apps/web/public/logo.svg" alt="" width="64" height="64">

**Storm** for short; part of [RealEntity](https://github.com/realentity).

**Your own automation agent, on your own server.** Tell Storm in a chat what you want taken care of: "keep my bills
and remind me before they're due", "find jobs that fit my CV and help me apply", "tell me when this laptop drops below
€900". Storm builds it: the pipelines that do the work, the data they keep, and the pages where you follow and manage
it. It reads your email, watches websites, feeds and APIs, works real web pages in a browser you can watch, and
prepares replies, form entries, uploads and calendar events. **Nothing leaves the system until you have seen exactly
what will be sent and pressed Act.** It learns from how you edit what it proposes.

Single user. Runs with Docker on a machine of yours, reached over your private network, not the Internet. Its LLM is
Claude, or **models on your own hardware** (Ollama or any OpenAI-compatible server), for every task or only some:
off by default, switched on and off in Settings ([docs/local-models.md](docs/local-models.md)).

![The Job Search App: postings scored against what you look for, grouped by where you are with each](docs/images/job-search.png)

## What it can do

### A job search, end to end

The Job Search App shows what Storm is for: work that spans several sites, your mailbox and your calendar, lasts for
weeks, and needs you only at the moments that matter.

1. **Teach it a job board once.** Open the board in the live browser and bring it to the list of postings. Storm
   proposes a recipe for reading it, outlines the items it would take on the page, and saves the recipe when you
   confirm. Do this for as many boards as you like.
2. **Every morning it reads all of them** without the LLM, page after page. It drops postings it has already seen
   and scores the new ones against your profile. The scores are **calibrated on what happened to your past
   applications**: interviews, rejections, silence.
3. **You get a shortlist**, best first, each with the reason for its score. You pick the ones worth applying to.
4. **It prepares each application.** It opens the posting's form (following its Apply button), reads every field,
   fills them from your profile, writes the free-text answers and attaches your CV. A question it can't answer
   ("notice period?") comes to you, and **your answer is remembered for the next form**. You see every field and
   file before **Act**. Before typing, it reads the form again and stops if anything changed.

   ![An application form at its gate: each field with where its value came from, the CV attached, Act or Reject](docs/images/application-gate.png)
5. **It keeps track.** A week later it reminds you to follow up, **unless the employer answered first**. Employers'
   emails move each job on to *responded*, *interview* or *rejected*. An invitation to an interview becomes a
   proposed calendar event, with prep notes and a warning if something else is on at that time.
6. **When a board changes its layout**, the recipe stops matching. A browser agent finds the list on the new page,
   proposes a corrected recipe for you to approve, and the run carries on with it.

How to teach, write, try and fix a recipe, and how a pipeline uses one: [docs/recipes.md](docs/recipes.md).

### Apps: describe one, and Storm builds it

An **App** is a small personal application: data types, list and detail pages, stages, forms, buttons, and the
pipelines that fill them. Say "I'm looking for a job" or "keep my bills" and the builder proposes the whole App, with
its pipelines, as one change for you to review. It starts each type from the schema.org type that means the same,
then dry-runs the source and fits the type to the data the source really returns. Later, "add a rating to jobs"
shows what changes in the App and in each of its pipelines.

You can also design an App with an AI client such as Claude Code, over MCP. It reads Storm's own steps, formats, rules
and example Apps, writes the App file with you and checks it as Import would; you import it yourself
([docs/api.md](docs/api.md#designing-an-app-with-an-ai-client)).

Apps are typed and versioned, so they keep working as they grow:

- A pipeline that writes a field its type doesn't have is refused when you save it, not discovered later on a page.
- Stages say who may move a data item where: a pipeline can mark a job *applied*, never move it back.
- Fields you own are never overwritten by a pipeline.
- A change to an App that would break one of its pipelines is refused, naming the pipeline.
- A change to a data item can start another pipeline: a job reaching *interview*, a price falling, a bill arriving.
- Forms take files and images, and pipelines can keep them too: an email's attachment, a download or a photo sent to
  the bot is kept on a data item and read back.
- Types point at each other: an entry's project and path are picked from lists (only the paths of that project), a
  project's page lists its entries grouped by path, each group with its own Add buttons, and deleting a project in use
  asks first.
- Lists reach across types: a column can show a field of what a data item points at, in the same App or in another
  App of yours it reads (each payment beside its bill's amount and due date), and the list sorts and groups by it.
  You pick these columns in the designer, no YAML needed. Every list copies or downloads as CSV, as filtered and
  searched.
- Forms show a field only when it applies (a repository's name only when the destination is a repository), with help
  under it.
- A field can hold a secret, encrypted like a credential and shown nowhere, or point at one of your credentials; a
  pipeline only carries it sealed, and it is opened only as a request sends it to an allowed host.

Ready-made Apps install from **Apps → Examples**: Releases to read (the starter: it needs nothing set up), Job Search, Bills, Prices, Releases, Tables, Trips, Clients, Apartments, Orders, Subscriptions, Car, Server ops (your monitors, checked every five minutes, and your cron jobs and backups, down when one stops reporting; incidents, a fix you approve when one goes down, and GitHub issues in each monitor's repository), Tasks, Memos, Papers (receipts, warranties and contracts, read from their photo or PDF; claims, contract reminders and a monthly expense report) Lockbox (your GitHub variables and secrets, kept encrypted and synced when you press Sync), Follow-ups (your emails nobody answered, a nudge for each approved as one batch every Monday), Meetings (requests to meet answered with your free times, booked when they choose), Quotes (quotes asked from your suppliers, compared side by side, one accepted), Hiring (applicants scored against your roles, invited or declined in batches), Tenders (tenders and grants scored against your profile, their forms filled for you to submit), Announcements (your releases announced on Mastodon, each post approved first) Newsletter (the week's links you pick, written up and emailed to your subscribers as one approved batch), Feeds (your feeds' new articles scored every morning against what you care about, the best kept to read and sent to you), Mentions (where your name, product or topic is mentioned in the news, on Reddit, Hacker News, GitHub and Mastodon: namesakes set aside, a complaint or an important one told at once, a digest every evening), Page watch (the pages you watch for what you said, each change weighed and kept as its timeline, told when your condition comes true or a change matters), Newsletter digest (the newsletters in your inbox, kept by sender and read for you as one digest on Sunday), Domains (your .com, .net and .org domains and their certificates, told before they expire; a taken one you want followed until it is free; names you describe, proposed and checked), Vulnerabilities (security advisories for the versions you run, weighed against how you use them, a GitHub issue opened when you approve it), CI failures (a failed GitHub workflow run, its failed jobs and annotations read and its likely cause said, an issue when you approve it), Errors (your Sentry or GlitchTip errors, a new one or one that jumps told at once, a digest every morning), Cloud cost (what your DigitalOcean, Linode and Vultr accounts cost this month, its forecast against your budget), Support desk (your support email, each request a ticket, a reply drafted from what Storm knows and sent once you approve it), Spending (what you spend, from /spent on Telegram with a receipt and from your bank's card-payment emails, counted once, against your monthly budgets), Health (your medicines reminded at their times and counted, told before one runs out; checkups in your calendar and the day before; your weight as a chart) and Journal (a line a day from Telegram with its mood and tags, your week and month read back to you, and this day a year ago).

Each App's page maps how it connects: what starts its pipelines, which types they write and read, and the pages that
show them. The Trips App:

![The Trips App's map: six pipelines, what starts each, the Trip and Booking types they write and read, and its pages](docs/images/app-map.png)

The **Data** page shows all your data in one place: every type of every App, with how many items it has, its
fields, the Apps that read it and the pipelines that read and write it. Open a type to see its items as its App lists
them.

### Topics: replies that know the subject

Storm's drafts never invent facts, so a reply about a project is only as good as what Storm knows about the project. A
**topic** (a project, a customer, a house purchase) is where it keeps that knowledge, built from your email and your
documents, and **nothing goes into it without your approval**.

1. **Say what belongs to it.** A word ("Orion"), a domain, a person, or a description in plain words. Storm sorts
   your new and sent email into your topics. When only the LLM thinks an email belongs to one, the email waits for your
   Yes.
2. **It proposes what is true.** From a topic's new email, its GitHub repository (decision records, specs), its Google
   Drive folder and the attachments of its email, Storm proposes facts: "Launch date: ~~February~~ → March", each with its source and the
   quote that shows it. You pick the ones that go in. Where sources disagree, you decide.

   ![A topic's facts, each with its source (an email, a decision record in its repository, or you) and the quote that shows it](docs/images/topic.png)

3. **Its replies use it.** A draft to a topic's email gets the topic's current facts and the passages of its documents
   closest to the question, and the gate shows what it drew on. A fact it doesn't have stays a placeholder.

   ![A reply drafted from the topic's facts, waiting for Act, with the facts it drew on and a placeholder for what it doesn't know](docs/images/topic-reply.png)

4. **You stay in charge.** Edit a fact, mark it no longer true or wrong, move it, split or merge topics, and undo any
   change. An old email read late never overwrites a newer fact.
5. **It learns.** Your edits of drafts become suggested facts, your decisions become suggested directions, and a group
   of emails no topic took becomes a suggested topic.

Two cards on the **Topics** page set it up: one keeps the topics up to date, one answers their email. A new topic can
also read its past email, after showing what that would cost. The guide: [docs/topics.md](docs/topics.md).

### More of what it handles

- **Bills from PDFs.** Bills arrive by email, often only as a PDF attachment. Storm reads issuer, amount, due date,
  period and reference from the email and the PDF. It keeps one record per bill (seeing the same bill again updates
  it) and puts a reminder in your calendar a few days before it's due. It warns you when an amount is well above that
  issuer's usual one.
- **Replies that sound like you.** It drafts replies to recruiters or clients using your most similar replies that
  you approved before as examples. Every edit you make becomes another example, and a nightly review of your edits
  suggests rules and pipeline changes for you to accept.
- **Nobody answered.** It finds emails you sent that got no reply and drafts a follow-up for you to approve.
- **Sites without an API.** Sign in to a site with a stored credential, read a page, download a statement, upload a
  document, or let an agent fill in an unfamiliar form. The agent can only fill: Storm records what it did, shows you
  every action, and repeats them exactly, without the LLM, only after you press **Act**.
- **Your own systems.** Read JSON APIs with a key, change things at an API after you approve the request, react to
  webhooks signed GitHub-style, and watch a PostgreSQL database read-only. For example, Storm can alert you when a
  table grows faster than usual, or propose a GitHub issue when one of its own pipelines fails.
- **Secrets you hand out.** Keep values like a deployment's secrets encrypted in an App and send them to an API that
  needs them, sealed to the receiver's public key when it asks for that (as GitHub does): no step and no LLM sees them
  on the way.

Each one is a pipeline you can read: [docs/capabilities.md](docs/capabilities.md#5-putting-it-together) lists them
with their steps, and [examples/](examples/) has them ready to paste.

## How it works

1. **You describe it** in the builder chat, in the app or on Telegram.
2. **Storm compiles it** into a pipeline made only of steps from a fixed catalog of over 50 step types: mail, browser,
   HTTP and RSS, uptime checks, LLM, data, database, calendar, topics, files, Telegram, timers and approval gates. The
   LLM can combine these steps but can't add new ones or write code. The compiler checks every reference, domain and
   recipient before a pipeline can be saved. You can read and edit the YAML or use the visual editor, and dry-run it
   before switching it on.

   ![The Job board pipeline's page: its steps as a graph by data flow, what it may do (here nothing leaves Storm) and the domains it may reach](docs/images/pipeline.png)

3. **It runs** on a schedule, on new email, from a webhook, on a Telegram command (`/task Buy milk`, or a photo
   captioned `/paper`), when an App's data changes, or when you press a button.
4. **It proposes, you act.** Every side effect (an email, a form submission, an upload, a calendar invite, an API
   call) waits behind a gate that shows exactly what will go out. Edit it if needed, then press **Act** in the app or
   on Telegram. A list's proposals are one decision: approve them all, or untick the ones you don't want. A pipeline
   you start yourself, with a button, can act without asking again, when you switch that on for it.
5. **It learns.** Your edits and rejections become examples for future drafts, and a nightly reflection suggests rules
   and pipeline changes for you to accept or reject.

## How it learns from you

Storm doesn't fine-tune a model. It keeps what it learns from you as data you can see, edit and switch off:

- **Every decision is recorded.** For each proposal, Storm keeps what it proposed, what you sent, the difference, and
  whether you approved, edited or rejected it.
- **Your approved texts become examples.** A reply or text you approve is kept with what it answered. The next draft
  of the same kind gets your three most similar approved texts as examples, for tone, length and structure, never for
  facts. This needs embeddings (Settings → AI: OpenAI's, or a model on your own server).
- **Your edits become rules.** Every night, a review of your edits and rejections suggests rules, such as "shorten
  recruiter replies" or "drop the opening pleasantries". A suggestion does nothing until you approve or edit it on the
  **Rules** page. From then on it goes into every LLM step it applies to.
- **Your pipelines improve.** The same review can suggest a change to a pipeline, such as a tighter filter or a
  different threshold. The builder turns it into a change for you to approve.
- **Your topics remember what is true.** Facts about your projects and customers are proposed from their email and
  documents and kept only after you approve them. A statement you add to a draft becomes a suggested fact for the
  topic, and your decisions on which email belongs where become suggested directions ([docs/topics.md](docs/topics.md)).
- **Your answers become facts.** A question it asked you while filling a form ("notice period?", "work permit?") is
  answered once and kept on your **Profile**, for every form after it.
- **Outcomes calibrate its judgement.** Scores for job postings take into account what happened to your past
  applications: which ones led to interviews, which were rejected, and which got no answer.
- **Broken site readers are repaired with you.** When a site changes, Storm proposes a fixed recipe for reading it, and
  saves it once you approve.

## Why you can give it your accounts

- **Nothing goes out without Act.** The compiler inserts a gate before every side effect, even if you didn't write one.
- **What you wrote is trusted; everything else is data.** Storm keeps the two apart all the way through. What you
  wrote yourself (the fields you mark `mine`, an address you typed on a Monitor, the recipients in your pipeline) is
  trusted, and only that decides where Storm sends, fetches or acts. Everything from outside (an email, a web page, a
  download, a webhook call, what an LLM writes, what a pipeline read) is data: shown, summarized and saved, never a
  target. An instruction hidden in an email can't redirect a reply: the compiler refuses any target that isn't yours,
  before the pipeline ever runs.
- **Programs get only what you grant.** Access tokens let a script or an AI client (over MCP) read your Apps' data or
  run their pipelines, App by App and type by type, read and write apart. What a program writes is data too: your
  own fields need a right of their own you give on purpose, so an AI that read a malicious page can't turn it into
  something Storm trusts. A token with only **Design Apps** reaches none of your data: it reads Storm's steps and
  examples, and checks an App file it wrote, which you import yourself. A token is shown once and kept only as a hash;
  every call is logged ([docs/api.md](docs/api.md)).
- **Secrets never reach the LLM.** Credentials are encrypted in PostgreSQL (envelope encryption, the key in `.env`);
  the LLM sees only references like `{{cred:github}}`; the real value is opened only for the step that uses it, and
  only on the hosts it is for. Email passwords and Google tokens are sealed the same way. The web-facing api seals
  them to a public key and holds no key that opens them: only the worker does.
- **You choose what each pipeline uses.** A pipeline names what it needs (a credential, an email or Google account, a
  setting), never your credentials themselves; you fill it on its **What it needs** card, once per pipeline or per
  App. Several email and Google accounts are fine, one the default.
- **Limits you set.** Allowed domains per pipeline, rate limits per step type, a monthly LLM budget, a kill switch.
  Private and VPN addresses are never fetched. The one exception: an uptime check (`http.check`, `net.check`) of an
  address you typed yourself on a Monitor, which says only whether it answers; a cloud's metadata address never.
- **Your email can stay at home.** With local models switched on, the steps that read your email, pages and
  documents send them to a model on your own hardware instead of an API ([docs/local-models.md](docs/local-models.md)).
- **A browser you can watch and take over.** Browser steps run in a real Chromium, visible live in the app. CAPTCHAs,
  2FA and odd dialogs are handed to you; you click and type on the site, then continue.
- **Everything recorded.** Each run keeps its pipeline version, steps, inputs, outputs, screenshots and traces.

## Before you start

| What | For | |
|---|---|---|
| **Docker** with Compose v2, about 4 GB of free memory and 5 GB of disk | Running Storm (Linux, macOS, or Windows with WSL) | Required |
| **A Claude API key** ([platform.claude.com](https://platform.claude.com/settings/keys)), entered in **Settings → AI** | The builder and every LLM step: triage, scoring, drafts, summaries. Paid per use; set a monthly budget in Settings | Required, unless local models do it all |
| **A local model server**: [Ollama](https://ollama.com), llama.cpp, vLLM, LM Studio | Running the LLM steps on your own hardware instead of Claude, for every task or only some. Off until you switch it on in Settings ([docs/local-models.md](docs/local-models.md)) | Optional |
| **PostgreSQL 17** with the `vector` (pgvector) and `citext` extensions | Storm's data. A bundled container works for trying it out | Required (bundled) |
| **An authenticator app** | The login: a password and a one-time code | Required |
| **A way to reach it over HTTPS**: Tailscale, a reverse proxy, or a VPN | Using it from other devices. Not needed on `localhost` | On a server |
| **A mailbox** with IMAP and SMTP (for Gmail, an app password), added in Settings | The email steps | Optional |
| **A Telegram bot** of your own, from @BotFather, entered in **Settings → Telegram** | Approvals and notifications on your phone. Commands and buttons also need a public address for webhooks | Optional |
| **A Google Cloud OAuth client**, entered in **Settings → Google** | Google Calendar steps and topics' Drive folders (several accounts, connected in Settings) | Optional |
| **Embeddings**: an OpenAI API key, or a model on your own server, in **Settings → AI** | Past replies as examples in new drafts, topics by meaning. That text then also goes to that server | Optional |

## Setup

### Try it on your machine

Only Docker is needed: `STORM_LOCAL=1` in the commands below starts PostgreSQL in a container next to Storm, so there
is no database to install or create. The app opens at `http://localhost:7100`. The commands are Bash: on Windows, run
them in WSL.

```bash
git clone https://github.com/realentity/realentity-storm.git
cd realentity-storm
cp .env.example .env && chmod 600 .env
openssl rand -hex 32                                   # your ENCRYPTION_KEY
```

Set these in `.env` (no spaces around `=`):

```
ENCRYPTION_KEY=<the 64 characters from openssl>
APP_ORIGIN=http://localhost:7100
TZ=Europe/London
```

The keys are already in the file: change their values, don't add second lines. `APP_ORIGIN` is the address you open
(7100 is `STORM_PORT`'s default). `DATABASE_URL` already points at the PostgreSQL container (`postgres` is its name on
the Docker network): leave it as it is.

**`.env` holds only the database, the encryption key and your login.** Claude, OpenAI and models on your own hardware
are set up in the app, in **Settings → AI**, after the first sign-in (step 7).

**The login, before the first start.** Storm has one user, who signs in with a password and a 6-digit code from an
authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, …). Both live in `.env`, so they have to
be there before Storm starts.

1. Make the folders for run files, your documents and your Apps' files:

   ```bash
   mkdir -p data/artifacts data/documents/app-files && sudo chown -R 1000:1000 data
   ```

2. Run the login setup. The first time, this builds the images (a few minutes). It asks for a password (at least 12
   characters, not shown as you type) and prints a QR code and two lines:

   ```bash
   STORM_LOCAL=1 ./docker/storm run --rm --no-deps api node dist/tools/auth-setup.js
   ```

   ```text
   APP_ADMIN_PASSWORD_HASH='$argon2id$v=19$…'
   APP_TOTP_SECRET=<32 capital letters and digits>
   ```

3. Scan the QR code with your authenticator app (or type in the secret it prints). Storm now appears in the app with
   a code that changes every 30 seconds.

4. Put the two lines into `.env` in place of the empty `APP_ADMIN_PASSWORD_HASH=` and `APP_TOTP_SECRET=`, exactly as
   printed: the single quotes keep the `$` signs. Nothing is written for you, and the password itself is stored
   nowhere, only its hash.

5. Start Storm:

   ```bash
   STORM_LOCAL=1 ./docker/storm up
   ```

6. Open `http://localhost:7100` and sign in with the password and the current code from the app.

7. **Settings → AI → Model servers → Add**: Claude with its API key, or a server of your own (Ollama:
   [docs/local-models.md](docs/local-models.md)), or both. Saving a key asks for the code from the app again. Each
   server has an on/off switch, and **Model per task** chooses which model does what.

**Apps → Examples** installs ready-made Apps and pipelines, each with a checklist of what it still needs. When a later
Storm brings a newer version of one, its page says so: **Update from the example** shows what changes, then updates it.
The **Builder** makes new ones from a description.

Changed `.env` later? `STORM_LOCAL=1 ./docker/storm up` again applies it. A new password or authenticator: run step 2
again and replace both lines.

### Run it on a server

[docs/self-hosting.md](docs/self-hosting.md): your own PostgreSQL, HTTPS in front, Telegram and webhooks, mail,
Calendar, updates, backups and the restore test.

### Develop

```bash
# Node 22.12+ or 24, pnpm 10, Docker
pnpm install
cp .env.example .env                                   # then set ENCRYPTION_KEY and DATABASE_URL to the
                                                       # localhost line above it; Claude goes in Settings → AI
docker compose -f docker/docker-compose.yml up -d postgres
pnpm db:migrate
pnpm auth:setup                                        # the login: password + authenticator code, into .env
pnpm --filter @realentity/storm-worker exec playwright install chromium
pnpm dev                                               # api, worker and web
```

Tests: `pnpm test` (unit), `pnpm test:e2e` (integration, PostgreSQL in Testcontainers), `pnpm test:web` (browser
tests with Playwright).

### `.env` at a glance

One `.env` in the repository root, shared by every part. [.env.example](.env.example) explains each key; Storm refuses
to start with an invalid value and names the key, never the value.

| Keys | What | When |
|---|---|---|
| `DATABASE_URL` | The PostgreSQL connection | Always |
| `ENCRYPTION_KEY` | Encrypts every stored credential. **Keep a copy outside the server**: without it no credential opens, not even from a backup | Always |
| `APP_ADMIN_PASSWORD_HASH`, `APP_TOTP_SECRET` | The login, from `auth-setup` (until they're set, nobody can sign in) | Always |
| `APP_ORIGIN` | Exactly the address you open in the browser, without a trailing `/`. Live updates accept only this origin | Always, except in development |
| `TZ` | Your time zone, for schedules, the morning brief and the weekly review. Empty: UTC in the containers | Recommended |
| `VNC_PASSWORD`, `VNC_VIEW_PASSWORD` | Watching and taking over browser runs live. Empty: browser runs still work, unwatched | Browser steps |
| `HEALTH_REPORT_TOKEN` | Lets the server's own jobs (backups, disk checks) report to the Health page | Optional |

The rest can stay as it is: the containers set the ports and folders themselves. **Not in `.env`:** they are settings,
changed without a restart, their secrets sealed in the database and saved with your authenticator code:

| Where | What |
|---|---|
| **Settings → AI** | Claude, OpenAI, models on your own servers, the model per task, the embeddings, the monthly budget |
| **Settings → Telegram** | The Storm bot (its token, your Telegram user id, the webhook secret) and the hooks address ([docs/telegram.md](docs/telegram.md)) |
| **Settings → Google** | Google's OAuth client, for the calendar steps and Drive folders ([docs/google-setup.md](docs/google-setup.md)) |
| **Settings → Runs & browser** | How long run files are kept, the live view's takeover timeout, the largest download |

## Documentation

| | |
|---|---|
| [docs/capabilities.md](docs/capabilities.md) | Apps, every step type, trigger and event, with examples |
| [docs/recipes.md](docs/recipes.md) | Recipes: reading a site's list (job ads, products) without an LLM, from teaching to fixing |
| [docs/topics.md](docs/topics.md) | Topics: what Storm knows about your projects and customers, and how your replies use it |
| [docs/design.md](docs/design.md) | How it works: principles, pipelines, gates, architecture, security, data model |
| [docs/self-hosting.md](docs/self-hosting.md) | Install, HTTPS, webhooks and Telegram, updates, backups |
| [docs/local-models.md](docs/local-models.md) | Local models: switching them on and off, which model, measured on a GPU and a CPU |
| [docs/telegram.md](docs/telegram.md) | What the bot does |
| [docs/api.md](docs/api.md) | The public API and MCP: access tokens, what they may do, connecting a script or an AI client |
| [docs/google-setup.md](docs/google-setup.md) | Connecting Google: Calendar, and Drive for topics |
| [examples/](examples/) | Example pipelines and Apps |

Comments and commits cite milestone ids such as `M12-T5`: they come from the project's development plan and mark
when and why something was added.

## How this was built

Storm was designed and directed by [Trayan Manolov](https://github.com/trayanm) and written with
[Claude Code](https://claude.com/claude-code), Anthropic's coding agent: plans, code, tests and documents came out of
that collaboration, with every change reviewed, tested and run on a real deployment before it was kept. The commits
don't carry per-commit AI attribution; this section is the disclosure for all of them.

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## License

[AGPL-3.0](LICENSE). If you run a modified Storm as a service for others, you must offer them its source.
