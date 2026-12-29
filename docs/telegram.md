# Telegram: what the Storm bot does and what you can do with it

Storm has its own Telegram bot. It does three jobs:

1. **It tells you things**: proposals waiting for approval, runs that need you, questions only you can answer,
   alerts, and a brief every morning, a digest every evening and a review every week.
2. **It takes commands**: start a pipeline, check status, read the inbox, use the kill switch, and your pipelines' own
   commands (`/task`, `/memo`, `/paper` with a photo).
3. **It builds pipelines**: a message that isn't a command goes to the pipeline builder, and you can save or dry-run
   what it proposes without leaving the chat.

It talks only to you. Anything from another user, a group chat, or a forwarded chat is ignored and gets no answer.

---

## 1. Setup (once)

In **Settings → Telegram → The Storm bot → Set up** (nothing goes in `.env`; no restart):

| Field | What it is |
| --- | --- |
| **Bot token** | The bot's token from @BotFather. Sealed in the database, never shown again (only its last four characters) |
| **Your chat id** | **Your Telegram user id**. In a private chat with the bot this is also the chat id |
| **Webhook secret** | The `secret_token` Telegram sends with each update. **Paste** the one your gateway checks, or **Generate** one: Storm shows it once and keeps only its hash |
| **Register the webhook** | Optional: Storm calls Telegram's `setWebhook` with the secret, at the address you give (Storm's `<hooks address>/telegram`, or your gateway's) |

Saving a token, a chat or a secret asks for the code from your authenticator app again: they decide where your
messages go and whose commands are taken. **Test** checks the token and sends a message to your chat; the switch turns
the bot off (nothing sent, no update taken) without forgetting it.

Without the token and chat id, nothing is sent and the bot ignores all messages. Pipelines still run.

With only the token and chat id (no webhook), the bot **sends** messages but cannot **receive** them: you get
notifications, but commands, buttons and the builder don't work.

Inbound path: Telegram → your public hooks address (a tunnel, a proxy or a gateway) → Storm's hooks-only site
(`127.0.0.1:7101`, `POST /hooks/*` only) → api `POST /api/hooks/telegram`. The api checks the secret header and your
user id. See [self-hosting.md](self-hosting.md) ("Webhooks and Telegram") for the setup and `setWebhook`.

**Setting:** *Settings → Telegram → Approve on Telegram* turns the Approve/Reject buttons on proposals on or off (default: on).
*Settings → Telegram → Morning brief* and *Weekly review* turn those messages on or off.

### 1.1 Bots for Apps (optional)

With many Apps on Telegram, one chat gets crowded and every message needs its command. An App can have a bot of its
own: in **Settings → Telegram → Bots for Apps → Add a bot**, give a second bot's token from @BotFather, choose its
Apps, and the command a message **without a command** starts:

| Field | What it is |
| --- | --- |
| **Bot token** | Another bot of yours (not the Storm bot), sealed like the Storm bot's |
| **Its Apps** | One or more; an App is on one bot at most (an App already on another is greyed out) |
| **Without a command** | One of those Apps' commands, e.g. `/paper`: a message, or a photo or a file without a caption command, starts it |
| **Register its webhook** | Paste the Storm bot's webhook secret (all bots share it; Storm keeps only its hash). Its address is the Storm bot's + `/<its id>`, or one you give |

Then everything of those Apps goes through that bot, and nothing else does:

| You send | To | What happens | The answer comes from |
| --- | --- | --- | --- |
| A photo, no caption | the Papers bot (default `/paper`) | `/paper` with the photo | the Papers bot |
| "Washing machine" as a PDF's caption | the Papers bot | `/paper Washing machine` with the PDF | the Papers bot |
| "Buy bread #home" | the Memos bot (default `/memo`) | `/memo Buy bread #home` | the Memos bot |
| `/memo …` | the Storm bot | nothing: "/memo is on @your_memos_bot: send it there" | the Storm bot |
| `/status`, `/run`, a message for the builder | an App bot | nothing: its commands, and that the rest is on the Storm bot | the App bot |

- The pipelines' own messages (`notify.telegram`) come from the App's bot too, whatever started the run: "Kept: …"
  after `/paper`, and Papers' reminders on its schedule.
- **Storm's** messages stay on the Storm bot: proposals and their buttons, "Storm needs you", questions, alerts, the
  brief, the digest and the review, also about a run of an App on another bot.
- Each bot's menu (the `/` button) has its own commands: an App bot's are its Apps'.
- The chat is the Storm bot's (your user id), so an App bot needs the Storm bot set up and on. Press **Start** once in
  each bot's chat: Telegram lets a bot message you only after that.
- Switching an App bot off, or removing it (asked first), puts its Apps back on the Storm bot. Removed, Storm asks
  Telegram to stop sending its updates. **Test** sends a message from it to your chat.
- A bot has one webhook: registering a bot in Storm takes it from wherever it pointed before (another tool's workflow).

---

## 2. Commands

| Command | What it does |
| --- | --- |
| `/run <pipeline>` | Starts a saved pipeline by its title, its acronym (`app/pipeline` for one in an App), or the start of its title |
| `/status` | Kill switch state, number of running and waiting runs, pending proposals, the last 5 runs |
| `/inbox` | The proposals waiting for you: one message each with buttons (up to 5), or a list if there are more |
| `/pause` | Turns the kill switch **on**: nothing runs or acts, and running runs are stopped |
| `/resume` | Turns the kill switch **off**: pipelines run again (stopped runs stay stopped) |
| `/new` | Starts a new chat with the pipeline builder |
| `/edit <pipeline>` | Starts a builder chat about an existing pipeline |
| `/help` (or any unknown command) | Lists the commands, your pipelines' too |
| *your pipelines' commands* | `/task Buy milk`, `/memo …`, `/paper …`: a pipeline triggered by `{ on: telegram.command, command: task }` (see below), while it is on |
| *a photo or a file with a command as its caption* | The same, with the photo or file: `/paper Washing machine` under a receipt's photo |
| *any other text* | Goes to the pipeline builder (see §4) |
| *a reply to a question* | Answers the question (see §3.3) |

Rules:
- Commands older than **5 minutes** are dropped. This happens when the bot couldn't be reached and Telegram sends
  them later.
- A pipeline is found by its title (alone, or with its App's: "Prices · Check prices") or its acronym (`price_watch`;
  `prices/prices` for one in an App), in any case. Failing those, the start of its title will do: `/run price`
  works if exactly one pipeline's title starts with "price". If more than one matches, or none does, the bot lists your
  pipelines. `/edit` finds one the same way.

### Your own commands

A pipeline triggered by `{ on: telegram.command, command: task, description: "Add a task" }` is started by `/task`,
with what follows it as `{{trigger.text}}` and a photo or file sent with it (the command as its caption) as
`{{trigger.file}}`, which `file.keep` stores in an App. Rules:

- Only while the pipeline is **on**, and only from your own chat, like every command.
- One pipeline per command: switching on a second pipeline with `/task` is refused, with a name to use instead
  (`/tasks_task`). The bot's own commands (`/run`, `/inbox`, …) can't be taken.
- The bot's menu (the `/` button in the chat) follows: Storm updates it when a pipeline with a command is switched on
  or off, saved, or deleted.
- The Tasks, Memos and Papers examples come with `/task`, `/memo` and `/paper`: switch those pipelines on.
- **Settings → Telegram → Telegram commands** lists them all: Storm's own, and each pipeline's with the pipeline it starts, those
  that are off too (they answer once on), and which pipeline has a command when two want it.
- A command of an App on a bot of its own (§1.1) answers on that bot only, and the list says which ("on @…"); the Storm
  bot's `/help` lists those last, by bot.

### Examples

```
You:  /run release
Bot:  Started Release watch.
      [Open the run]
```

```
You:  /run p
Bot:  "p" could be: Price watch, Product watch. Pipelines: Bills, Daily digest, Price watch, Product watch, Release watch, …
```

```
You:  /status
Bot:  Kill switch: off
      Running or queued: 1 · waiting for you: 0 · proposals: 3

      Last runs:
      • Release watch: SUCCEEDED (telegram, 2026-11-02 08:14 UTC)
      • Daily digest: SUCCEEDED (schedule, 2026-11-01 17:00 UTC)
      • Price watch: FAILED (schedule, 2026-11-01 08:00 UTC)
      [Open Storm]
```

```
You:  /pause
Bot:  Kill switch on: nothing runs or acts. 2 run(s) stopped.

You:  /resume
Bot:  Kill switch off: pipelines run again (stopped runs stay stopped).
```

---

## 3. What the bot tells you

### 3.1 Proposals: approve or reject from the chat

When a run reaches a gate (`gate.act` or `gate.review`), each new proposal arrives as its own message, except a
batch: a `gate.act` step's proposals over a list (`forEach`) come as one message (see below). If a run brings more than
5 messages at once, you get a single message with a link to the inbox instead. Dry runs never notify, and a run of a
pipeline that acts without asking (its switch on, started by you) has nothing to approve.

```
Bot:  Storm · Job Search · Application replies: approve email.send?
      Target: hr@example.com

      From: me@example.com (Job search)
      to: hr@example.com
      subject: Re: Senior Backend Engineer
      body:
      Hi Maria, thanks for getting back to me…
      [Approve] [Reject] [Open]
```

An email starts with **From**: the email account it goes out from (the one its pipeline chose, else your default
account), so with several accounts you see which one before you approve. Without an account to send it from, it says
so.

When you decide, whether here, in Storm or anywhere else, the message is edited to show the outcome and its buttons
are removed.

**Approve** appears, and works, only when all of these are true:
- the message shows the whole payload (not cut off for length),
- it is a `gate.act` proposal (for `gate.review` you pick items in Storm),
- the proposal is still waiting,
- the payload hasn't changed since the message was sent (the button carries its hash),
- nothing new is targeted (a new target must be approved in Storm).

If any of these fails, the button says why and you open the proposal in Storm instead. **Reject** always works on a
waiting `gate.act` proposal.

**A batch.** A step that acts on each item of a list makes one proposal per item; they arrive as one message, each
item on a line with its target and payload (encrypted values as `***`):

```
Bot:  Storm · Lockbox · Sync: approve 3 × http.request?

      #1 → api.github.com
         method: PUT · url: …/actions/secrets/DATABASE_URL · body: {"encrypted_value":"***", …}
      #2 → api.github.com
         …
      [Approve all 3] [Open the inbox]
```

**Approve all** approves every item as shown, at once, and the run goes on once. It works under the same conditions
as Approve, for the whole batch: the message shows it in full, nothing new is targeted, and the batch is as it was
when told (the button carries a hash of its proposals: one decided in Storm since refuses it). To approve only some,
or to edit one, open the inbox: the batch is one card there, every item ticked; untick the ones you don't want and
press **Approve**.

### 3.2 "Storm needs you": takeovers

A browser step that hits a CAPTCHA, a 2FA prompt, a failed sign-in or a missing element waits with the page open:

```
Bot:  Storm needs you: CAPTCHA at apply (jobs.example.com).
      [Open the live view]
```

Open the live view, solve it, then press Continue (or Abort) in Storm. If nobody responds within the takeover timeout
(Settings → Runs & browser, 30 minutes by default), the step fails.

### 3.3 Questions: reply to answer

When a form asks something that neither your profile nor your facts answer, the run asks you:

```
Bot:  Storm asks (a form on jobs.example.com): What is your notice period?
      Reply to this message with your answer. It's kept as a fact, so the next form won't ask again.
      [Answer on Storm]

You:  (reply to that message) 1 month
Bot:  Thanks: "What is your notice period?" is 1 month. Kept for the next forms; the run goes on.
```

It must be a Telegram **reply** to the question's message (swipe or long-press → Reply). A new message would go to
the builder instead. The answer is saved on the Profile page as a fact.

### 3.4 Scheduled messages

| Message | When (your `TZ`) | Contents | Switch |
| --- | --- | --- | --- |
| Morning brief | every day 07:30 | Today's calendar (if Google is connected), what waits for you, failures in the last day | Settings |
| Daily digest | every day 19:00 | What ran, what waits, what failed, suggestions, LLM cost | the `Daily digest` pipeline ([examples/system/daily-digest/daily-digest.yaml](../examples/system/daily-digest/daily-digest.yaml)) |
| Weekly review | Sunday 19:00 | The 7-day digest, budget so far, where the money went, recipes that found nothing for a while | Settings |

### 3.5 Alerts

- **Worker down / back**: when the worker's heartbeat stops, and again when it returns (once per change).
- **Health reports**: a job on the host (backups, the restore test, …) that reports a failure or stops reporting, once,
  and again when it recovers.
- **LLM budget**: at 80% of the monthly budget, and when the budget is reached (non-essential pipelines then stop
  before their next LLM step). Includes an *Open Settings* button.
- **Broken recipe**: a recipe that no longer matches its page, with a button to the recipe.
- **Google Calendar needs reconnecting**: includes a *Reconnect* button. The waiting run continues once you sign in.

---

## 4. Building pipelines by chatting

Any message that isn't a command or a reply to a question goes to the **pipeline builder**, the same one as on the
Builder page. While it works you see "typing…", and then you get its answer with the proposed pipeline:

```
You:  Every morning at 9, check the Hacker News front page and tell me about anything mentioning Postgres.

Bot:  Here's a pipeline that reads the front page daily and messages you only when a story mentions Postgres.

      Proposal: Daily Postgres mentions on Hacker News
      HN Postgres watch, on the schedule 0 9 * * * (Europe/Sofia)
      1. page: http.fetch
      2. postgres: data.filter
      3. seen: data.save
      4. tell: notify.telegram

      (/new starts over)
      [Save] [Dry run]
      [Open in Storm]
```

Then:
- **Dry run** runs it without sending anything. Gates show only what would happen. You get a link to the run.
- **Save** saves it as a pipeline (or as the next version when editing). A scheduled or triggered pipeline is saved
  **off**, and the bot offers **Turn on**. A manual one is started with `/run`.
- Keep talking to refine it ("only weekdays", "also include MySQL"). The chat continues while you're active (2
  hours without a message, or the chat's token cap, starts a new one). `/new` starts over right away.

Editing an existing pipeline:

```
You:  /edit price watch
Bot:  Talking about Price watch v3: what should change?
You:  Also tell me when something becomes more expensive by more than 10%.
Bot:  … [Save as v4] [Dry run] [Open in Storm]
```

If the builder's last attempt didn't compile, the answer lists the errors. If it refuses (busy, no API key, cost
cap), the bot says so.

---

## 5. Sending your own messages from a pipeline: `notify.telegram`

Any pipeline can message you with the `notify.telegram` step. It sends only to your chat, and in a dry run the text
starts with `[Dry run]`. It comes from the bot of the pipeline's App: its own (§1.1) while that is on, else the Storm bot. Use `{{…}}` to insert outputs from earlier steps, and `when:` to send only when there is
something to say.

### Example: tell you only when something changed

For example, a price watch:

```yaml
title: Price watch
trigger: { schedule: "0 10 * * *", tz: Europe/Sofia }
steps:
  - id: list
    type: browser.extract
    with: { recipes: [shop_hdd], maxItems: 100 }
  - id: prices
    type: data.history
    with: { items: "{{list.items}}", collection: prices, key: url, value: price }
  - id: cheaper
    type: data.filter
    with:
      items: "{{prices.items}}"
      where: [{ field: history.direction, op: eq, value: down }]
  - id: lines
    type: llm.generate
    when: "{{cheaper.items}}"            # nothing cheaper → this step and the message are skipped
    with:
      instruction: "One line per product: title, old price → new price, then its url."
      context: "{{cheaper.items}}"
  - id: tell
    type: notify.telegram
    with: { text: "Cheaper today:\n{{lines.text}}" }
```

### Example: a simple reminder

```yaml
title: Water the plants
trigger: { schedule: "0 18 * * 3,6", tz: Europe/Sofia }   # Wednesday and Saturday at 18:00
steps:
  - id: tell
    type: notify.telegram
    with: { text: "Water the plants 🌱" }
```

### Example: one message per item

From [examples/apps/job-search.yaml](../examples/apps/job-search.yaml). `forEach` sends one message per
item, and `when` limits it to items whose status changed:

```yaml
  - id: tell
    type: notify.telegram
    forEach: "{{triage.kept}}"
    when: "{{outcome.changed}}"
    with:
      text: "…"
```

### Example: the daily digest

```yaml
title: Daily digest
trigger: { schedule: "0 19 * * *", tz: Europe/Sofia }
steps:
  - id: digest
    type: notify.digest
    with: { hours: 24 }
```

Mark it **Essential** on its page so it keeps running after the LLM budget is spent (it doesn't use the LLM).

Other pipelines that use Telegram: [release-watch.yaml](../examples/apps/releases.yaml),
[prices.yaml](../examples/apps/prices.yaml), [bills.yaml](../examples/apps/bills.yaml),
[release-notes.yaml](../examples/apps/releases.yaml).

---

## 6. Limits and what the bot won't do

- **Only you.** Messages from other users, groups or channels are ignored without a reply.
- **It doesn't act on its own from the chat.** Side effects still go through gates. Telegram can approve only
  complete, unchanged proposals whose targets you've approved before.
- **Message length:** Telegram's limit is 4096 characters. Longer proposals are cut off and must be decided in Storm.
  Longer builder answers are truncated.
- **No voice, and images or files only with a command:** a photo or file captioned with a pipeline's command
  (`/paper …`) goes to that pipeline; any other image, file or voice message is ignored. On an App bot with a default
  command (§1.1), a photo or file without one goes to that command.
- **Item picking (`gate.review`) is done in Storm**, not in the chat.
- **Late commands are dropped** (older than 5 minutes). Button presses and replies are still handled.

## 7. Troubleshooting

| Symptom | Cause |
| --- | --- |
| Nothing is ever sent | The bot isn't set up, or it is switched off (Settings → Telegram); **Test** says why |
| Notifications arrive, but the bot doesn't respond | The webhook isn't registered, or the secret saved in Settings isn't the `secret_token` it was registered with (the hooks site answers 404): save the secret again and tick **Register** |
| Calls arrive but the bot is silent | The chat id saved in Settings isn't your user id |
| No Approve button | The payload was too long, it's a `gate.review`, or *Approve on Telegram* is off |
| "It changed since this message" | The payload was edited after the message was sent: decide in Storm |
| A reply to a question went to the builder | It was a new message, not a Telegram *reply* to the question |
| An App bot doesn't answer | It, or the Storm bot, is switched off; its webhook wasn't registered from Storm with the Storm bot's secret; or a gateway in front doesn't pass `/hooks/telegram/<its id>` |
| A command answers "is on @…" | Its App is on that bot (§1.1): send it there, or take the App off the bot in Settings |
| An App bot can't send you anything | Press **Start** in its chat once |
