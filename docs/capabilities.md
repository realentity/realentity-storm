# Capabilities: what Storm can do, and every step type

Storm runs **pipelines**: short lists of steps, written in YAML (by hand, or by the pipeline builder from a chat
message), that read things, think about them with the LLM, and act only after you approve. A pipeline can do only what
its steps can do, and it can use only steps from the **step catalog** below. The LLM never invents new capabilities;
a new capability is a new step written in code ([packages/steps/src/catalog.ts](../packages/steps/src/catalog.ts)
is the source of truth, the implementations are in [apps/worker/src/steps/](../apps/worker/src/steps/)).

Ready-made pipelines to copy are in [examples/](../examples/). This document explains the building blocks.

---

## 1. At a glance

| Area | What it can do | Steps |
| --- | --- | --- |
| Lists of data | Deduplicate, filter, save and compare with last time, read back an App's data items, track a number over time, reshape an API's JSON, map items of another shape onto a data type, tell once when a number crosses a line | `data.dedupe`, `data.filter`, `data.save`, `data.read`, `data.history`, `data.map`, `data.mapTo`, `data.alert` |
| Databases | Read your own PostgreSQL database with one query, read-only | `db.query` |
| The web without a browser | Read RSS/Atom feeds, JSON APIs (with a key) and pages; read a page's machine-readable data (the browser only when the page needs it); log in to an API for a run; change something at an API after you approve | `http.fetch`, `page.data`, `http.session`, `http.request` |
| Uptime | Check whether a web address, a port or a host answers, how fast, and when its certificate expires; on your network too | `http.check`, `net.check` |
| LLM | Label, score, write, summarize, pull fields out of text | `llm.classify`, `llm.score`, `llm.generate`, `llm.summarize`, `llm.extract` |
| Email | Read new mail, triage it, read its attachments' text, draft replies, find unanswered emails, draft follow-ups, send | `email.fetch`, `email.classify`, `email.attachments`, `email.draftReply`, `email.awaiting`, `email.send` |
| Topics | Sort email into the subjects you keep a memory of (a project, a customer), and keep what is true about each, with your approval; read their documents where they live (GitHub, Google Drive) for drafts to quote | `topic.match`, `topic.extract`, `topic.apply`, `topic.tidy`, `git.changes`, `drive.changes`, `topic.index`, `topic.attachments` |
| Google Calendar | Find events, create events (with invites and Meet links) | `calendar.find`, `calendar.create` |
| Browser | Open pages (with sign-in), read lists with recipes and each item's own page, teach recipes, read and fill forms, let an agent work a page, download and upload files | `browser.open`, `browser.extract`, `browser.details`, `browser.teach`, `browser.mapForm`, `browser.fillAndSubmit`, `browser.agent`, `browser.submit`, `browser.download`, `browser.upload` |
| Documents | Read a stored document, a downloaded file or an App's file; keep an email's attachments in an App | `file.read`, `file.keep` |
| You in the loop | Pick items from a list, approve an action, or a list's actions at once (a pipeline you start yourself can act without asking, when you switch that on) | `gate.review`, `gate.act` |
| Telling you | A Telegram message, a digest | `notify.telegram`, `notify.digest` |
| Timing | Start another pipeline later, cancel it | `flow.later`, `flow.cancel` |

---

## 2. How a pipeline is written

```yaml
title: Release watch                     # what you read; /run takes it too
acronym: release_watch                   # its key, what run:, flow.later and run.finished name it by; optional: made
                                         # from the title when first saved, never changed
description: New releases, summarized.   # optional
trigger: { schedule: "0 9 * * *", tz: Europe/Sofia }   # see §3; default: manual
policy:
  allowedDomains: [github.com]           # hosts the pipeline may read from or act on; *.github.com: its subdomains
  allowedRecipients: []                  # extra email addresses it may send to
limits:
  email.send: 10/day                     # at most N runs of a side-effect step type (⚡) per hour or day
steps:
  - id: feeds                            # a lowercase letter first, then letters, digits, _ (up to 40); not item,
                                         # cred or trigger; used in references
    type: http.fetch                     # a step type from the catalog
    with: { url: https://github.com/nodejs/node/releases.atom }
  - id: tell
    type: notify.telegram
    when: "{{feeds.items}}"              # skip the step when the value is empty
    with: { text: "New releases: {{feeds.items}}" }
```

A pipeline's **title** is what you read and may change; titles may repeat. Its **acronym** (`snake_case`, unique among
your pipelines) is its key: left out, Storm makes one from the title when it is first saved and writes it in; a save
with another one is refused. Outside its App (runs, the inbox, Telegram) it is shown under its App's title too:
"Tables · Growth".

### 2.1 References

A step's inputs can use the outputs of earlier steps:

| Reference | Meaning |
| --- | --- |
| `{{search.items}}` | The `items` output of the step with id `search` |
| `{{invite.values.start}}` | A nested field |
| `{{item}}`, `{{item.url}}` | The current item, inside a step with `forEach` |
| `{{trigger.message.from}}` | Data from the event or webhook that started the run (§3) |
| `{{cred:github}}` | The credential filling the pipeline's (or its App's) slot `github` (§2.6); only where a step takes credentials |
| `{{setting.repository}}` | The text filling its slot `repository` (§2.6), e.g. part of an address |

A value that is **exactly** one reference passes the value as it is (a list stays a list). A reference inside text
(`"Hello {{item.fromName}}"`) is turned into text. The compiler checks every reference and its type before the
pipeline can be saved. A `query` of `http.fetch` or `http.request` takes a number or true/false as its text, so
`latitude: "{{item.latitude}}"` works with a number from an API's JSON.

**Transforms (M52)** change a reference's value, after a `|`, in order:

| Transform | Gives |
| --- | --- |
| `{{item.name \| base64}}` | The text as base64 (UTF-8): basic auth, an API that wants a value encoded |
| `{{item.value \| sealedBox: key.json.key}}` | The text sealed to the base64 public key the reference after `:` gives (libsodium's `crypto_box_seal`, as base64): only that key's owner opens it, as GitHub wants a secret |

A plain value is transformed as the step's inputs are read. An App's encrypted field stays sealed: it is opened and
transformed only as `http.request` sends it, after its gate. A credential (`{{cred:…}}`) takes no transform.

### 2.2 `forEach`, `when`, `retries`, `onError`

- **`forEach: "{{triage.kept}}"`** runs the step once per item. Several steps that loop over the same list stay
  aligned: inside the loop, `{{draft.body}}` is the draft for *this* item.
- **`when: "{{save.added}}"`** runs the step only when the value is not empty (a non-empty list or text, `true`, a
  number other than 0, an object). A skipped step also skips the later steps that use its output. Inside `forEach`,
  `when` is checked per item.
- **`retries: 2`** retries a failed step up to 5 times. Side-effect steps are never retried.
- **`onError: continue`** (M54, with `forEach`): an item that fails (after its retries) is recorded and the other items
  still run; that item's later steps over the same list are skipped. The run ends done, its summary saying which
  failed ("2 items failed: put #3, put #7"). Without it, the first failure fails the run. On the step's card: *If an
  item fails, go on with the others*.
- **A failed read says what went wrong (M75-T3)**, on its step in the run, beside its message:
  - *Can't reach it* (`connection`): DNS, a refused connection, a timeout, TLS, a wrong host or database;
  - *The credential doesn't work* (`auth`): HTTP 401 or 403, a password or a role the database refuses, a mailbox's
    login refused, Google's access revoked;
  - *The request failed* (`answer`): another 4xx or a 5xx, with its status and a short excerpt of what it said; an SQL
    error;
  - *The answer can't be read* (`shape`): not JSON, `itemsAt` not there or not a list, an answer `data.mapTo` finds
    none of its paths in.

  `http.fetch`, `http.request` and `db.query` say all four; the email, Google and Telegram steps the first three.
  Items `data.mapTo` can't make into data items are no failure (*Items can't be made of it*, `mapping`): they are left
  out, each with why in its `invalid`, and the run says how many. What looks like a secret is blanked in every step's
  error before it is kept: a URL's password, a secret's query parameter (`apikey=`, `token=`, …), an Authorization
  header, a bearer token, a connection string's or a setting's `password=` (`DB_PASSWORD=` too).
- **Every outside request is logged (M75-T4)**, one row each, kept 30 days: when, the App, pipeline, run and step,
  what it reached (an address's origin, a database by its host and name, a mail server), the method and the path
  (never the query), its status, a failure's kind, how long it took, and what it was reached with (a credential, an
  email or Google account, by id). Written by `http.fetch`, `http.request`, `db.query` and the email, Google and
  Telegram steps; never a secret. **Settings → Outside systems** lists each system from it, read only: the Apps and
  pipelines that use it, what it is reached with (under its name now), when it last worked, its last failure (its
  kind, when, a link to the run) and its failures in the last 7 days; opened, its latest requests.

### 2.3 Safety rules the compiler enforces

- **Every side effect waits for you.** `http.request`, `email.send`, `calendar.create`, `browser.fillAndSubmit`,
  `browser.upload` and `browser.submit` always get a `gate.act` before them. If you don't write one, the compiler inserts it. The run pauses
  and shows the exact payload (recipient, subject, body, form fields). Nothing goes out until you press **Act**, in the
  app or on Telegram.
- **Unless you start it yourself (M54).** On a pipeline's page, *Act without asking when I start it* (it asks first)
  makes starting it the approval: a run you start (**Run**, an App's button, `/run` on Telegram) approves its gates
  itself, each recorded as approved by starting the run. Only targets written in the pipeline: one taken from data
  (an email's sender, a step's output) still waits. A schedule, an event or a webhook still waits. A dry run never acts.
  It is for the version you turned it on for: the next version is off again until you turn it on. The builder can't
  turn it on (it isn't in the YAML).
- **Targets never come from LLM text.** The recipient of an email, the guests of an event and the address of a form
  must come from real data: the sender of a fetched email, a posting's own URL, a literal in the pipeline, or
  `policy`. `to: "{{draft.body}}"` is rejected.
- **An address from an App's data is approved once, in Storm (M59-T5).** A field of a data item of the App's own type
  that pipelines write (a Candidate's email, a Tender's site) may be a target: `{{item.<field>}}` over `data.read`'s
  items of it, or `{{trigger.item.<field>}}` of its change or button. It was written from what an email, page or feed
  said, so the first time it waits at the gate marked new, saying where it comes from ("from a candidate's data,
  written by a pipeline: never approved"), with a tick of its own: Act (or a batch's Approve) waits until it is
  ticked, and an unticked row of a batch asks for none. Telegram's buttons open Storm for it, and auto-approve never
  takes it. Once the side effect is done, the App knows it (per App: one known in Hiring is new in Clients): the next
  gate shows it "approved <date>", with no tick. A dry run, a failed step or an edit's address in place of the one
  written keeps nothing. The App's page lists them under **Approved addresses** (when first approved, by which run,
  and last); **Forget** (it asks first) makes one new again at the next gate. Another App's data (`uses:`), a
  `data.mapTo`'s items and `trigger.before` stay refused.
- **Domains are allowlisted.** `http.fetch`, `http.session`, `page.data` and the browser steps only go to hosts the
  pipeline names in `policy.allowedDomains` (or a host literally written in the step); `http.request` to one of those or
  one approved at its gate. A host may be `*.example.com`: its subdomains. Private and VPN addresses are never read.
- **Checks reach only addresses you chose (M47).** `http.check`'s and `net.check`'s address is written in the pipeline
  or is exactly a field of mine of an App's data item (a Monitor's address you typed); never from emails, pages, webhooks or
  other steps. Only the latter may be a private, LAN or Tailscale address; loopback, link-local and a cloud's metadata
  service never. A check says only whether it answers. It reads the page only for `http.check`'s `match`, which is
  written in the pipeline or is a field of mine too (an expression from elsewhere could probe a page of yours), and
  then says only whether it matched, never any of the page.
- **Credentials only go where a step takes them.** `{{cred:…}}` is accepted only by `browser.open` (for its `login`),
  `http.fetch`'s and `http.request`'s `headers` and `query`, `http.session`'s `headers`, and `db.query`'s `connection`,
  and opened only on the hosts the credential allows. LLM steps never see one, nor its name (§2.6).
- **A session's token stays the run's (M59-T8).** `http.session` sends only what you typed (literals, fields of a type
  of mine, settings, and a secret: an encrypted or credential field, or `{{cred:…}}`), never outside data, another
  step's output or LLM text, and must send a secret: it is a login, not a request that changes something (that is
  `http.request`, behind its gate). Of its answer it keeps only the fields `keep` names, sealed; those go only into
  `http.request`'s and `http.fetch`'s `headers` and `query`, are opened only for the host that gave them and only in
  the same run, and are shown as `***`.
- **Budget.** Steps that call the LLM stop once the monthly LLM budget is spent, unless the pipeline is marked
  *essential*.
- **One headed browser.** Runs that use the watchable (headed) browser run one at a time.
- **Dry run.** Every pipeline can be dry-run first: it reads for real, but sends, saves and schedules nothing.
  On the editor's cards, *Try up to here* dry-runs it up to one step: the steps after it don't run, the step shows what
  it gave, and the cards after it pick from that. A pipeline started by an event or a webhook gets one: the event its
  last real run got, else for `flow.later` a start scheduled for it, for `entity.changed` and `entity.action` the
  newest item of the type in its App, else a made-up example of the event (example.com addresses, an empty item).

### 2.4 Numbers over time (`collection`)

`data.history` with a `collection` keeps a number per item over time (a price, a count), for an App's charts and for
alerts. M74-T6d2: a collection is named by its acronym (snake_case, e.g. `listing_prices`), and the first run that
writes into it makes it, titled from its acronym (Listing prices); a dry run makes none, and what only reads one (an
App's history charts) sees nothing until it is made. A saved pipeline holds the collections it names that are there by
id: one removed and made again since stops its run until the pipeline is saved again. What a pipeline saw, item by
item, is kept in a type of its App (`data.save` with `type`, §2.5): M77-T4 retired `data.save`'s own lists
(`collection`, `key`) and `data.dedupe`'s `againstCollection`, and a text that still gives one is refused saying so.

### 2.5 Apps and data types

An **App** (the Apps page) groups what belongs together, Job Search or Bills, and declares the shape of its data as
**types**. A pipeline joins an App with `app:` and the App's acronym (`app: job_search`); its `data.save { type }` writes data items of a type (by the type's acronym), `data.read`
reads them back and `{ on: entity.changed }` starts it when one changes. The compiler checks every field they name
against the App, so `{{item.salery}}` is refused when the pipeline is saved, not found out on a page.

An App may also keep nothing (M77): `title:` alone is a small App, the home of a pipeline that connects to nothing (a
new pipeline's editor offers "in a new App of its own", and the builder saves a new pipeline that names no App so). Storm's own Apps (Topics, Site recipes, Daily digest) are named
the same way (`app: topics`) and keep their data in Storm's own tables. Every pipeline is in an App: a text that names
none is refused ("say which App it is in"), unless it is saved into a new App of its own.

```yaml
title: Job Search
acronym: job_search              # its key, as for a pipeline (§2): unique among your Apps, never changed
category: Work                   # the group it is shown in on the Apps page (optional)
icon: briefcase
types:
  job:
    title: Job offer             # what you read (default made from its key: Job)
    key: url                     # one data item per url
    titleField: title            # the field it is named by on its pages (default its key)
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      salary: { type: money, currency: currency }
      currency: { type: text }
      status: { type: enum, values: [new, applied, rejected] }
      favorite: { type: yesno, mine: true }     # set by you; pipelines never write it
```

- **Keys (M74-T4b2):** a type, a field (each part of a dotted one: `company.legal_name`), a stage's field and its
  states are keyed as an App and a pipeline are, by acronyms: lowercase snake_case (`job`, `job_offer`, `due_date`,
  `in_review`), at most 64 characters, never changed. Another form (`Job`, `dueDate`, `In review`) is refused, and the
  check says so. Pipelines, pages and uses name them by these keys. A type's `key` field is text, a url, an email or a
  number, and never `mine` (pipelines write it). An item `data.save` keeps fills a field only
  under that exact key: what an API or a site gives (`dueDate`, `issuer.legalName`) is mapped to the type's keys
  first (`data.mapTo`, M75), never matched by a guess (see `data.save`).
- **Titles (M74-T4b1):** a type's `title` is what you read for it, a field's `label`, a stage's state's title under
  `titles` (below); one without is shown by its key in words (`due_date`: Due date). Changing one renames it and
  nothing else. A type's `titleField` is the field a data item is named by: the link on its list, the heading of its page.
  A type may have a `description` (what it is, up to 500 characters), a stage a `label` (its field's name on the pages).
- **Kinds:** `text`, `longtext`, `number`, `money` (with `currency`: the field holding its code), `date`,
  `datetime`, `url` (http(s) only), `email`, `yesno`, `enum` (with `values`), `list`, `file`, `image`, `ref` (with
  `to`, M55), `credential` (with `for`, M57). A field may be nested by a dotted name (`company.name`). `help` (any
  field) is a line under its input on the form: what to write there.
- **References (M55):** `project: { type: ref, to: project }` points at a data item of another type of the App (`to:` by the type's acronym): its form
  picks one from a list (by title), it holds that data item's key (`{{item.project}}` is the key), and a list can filter
  by it (`filters: [project]`, its choices the Projects). Only one that is there is saved. Deleting a data item others
  point at says how many first; they keep its key. Lists, pages and search show a ref by its data item's title (M56).
- **Matching refs, lists of refs (M56):** `path: { type: ref, to: path, match: project }` is picked only among the
  Paths whose `project` is the entry's (both refs to the same type); the form lists them once the project is chosen,
  and the api refuses another's. `paths: { type: list, of: ref, to: path }` holds several, in the order picked (the
  form moves them up and down); `{{item.paths}}` is their keys.
- **Lists of text (M65):** `tags: { type: list, of: text }` holds free values (tags), typed one per line on the form
  (M76: `control: chips` for a tag input; `values:` for several of a fixed few, picked).
  A save cleans rather than refuses: values trimmed, empty ones dropped, each kept once with its first spelling
  (`unique: false` keeps repeats), at most 200 of 200 characters each. "Home" and "home" are the same tag unless
  `caseSensitive: true`, when saved, searched and in `where`'s `contains` (`{ field: tags, op: contains, value: home }`
  in data.read). One value given as text is a one-item list, so a field that held one value (an enum) can become a list
  without moving its data. A list page searches its lists of text by default.
- **Credentials (M57):** `token: { type: credential, for: api.github.com }` holds one of your credentials, by id: the
  form lists the ones allowed on that host, by name, with **New** to add one there (the field's `help` on it). Only on
  a type of mine (pipelines never write which credential it is). A pipeline gets it as a handle (shown `***`), which
  `http.fetch` and `http.request` open only for a host the credential allows; it is never compared or sorted by.
- **Fields shown by others (M56):** `when: { kind: secret }` (or `{ destination: [repository, environment] }`, by an
  enum or a yes/no field) puts a field on the form only while the others are so; it is required only then.
- **Related lists (M55):** a view page's `related: [{ type: entry, by: project, label, columns, filters, add: true }]`
  lists on a Project's page the Entries whose `project` is that Project, with their own filters (M76: the fields a list
  filters by, each drawn by its control, its choices and counts from the Entries of that Project); `add` adds one there,
  its `project` set and kept. M56: `add: [{ label: Add secret, set: { kind: secret } }, …]` gives a button each, its
  form with those fields set; `group: path` (an enum or a ref) shows a group for each value, or each data item (the
  Project's own Paths, as `path` matches by `project`), empty ones too, each with its buttons; an add takes the
  group and the filters chosen.
- **Files and images (M46):** uploaded on the data item's form (up to the download limit, Settings → Runs & browser), checked by their content: an
  `image` is a PNG, JPEG, WebP or GIF (never SVG) and gets a thumbnail, shown in lists and on its page; a `file` is
  also a PDF, an office document (DOCX, XLSX, ODT, ODS) or text (TXT, MD, CSV), a download. The data item holds
  `{ id, name, mime, size }`, never the bytes; a file replaced or cleared on the form, or whose data item or App is
  deleted, goes with it. A pipeline keeps a file with `file.keep` (an email's attachments, a download) and puts its
  reference in data.save's item; a save that doesn't name the field keeps the file there, and `null` clears it (the
  file goes once nothing in its data item names it). `file.read` reads a file's
  text, `llm.extract`'s `files` shows the model its images and PDFs. Only the pipeline's own App's files.
- **Writing:** each field is read as its kind (`"4 500"` → 4500, an ISO date and time → its date). An item is
  saved over what pipelines wrote before, by one rule for every kind of value (M72):

  | The item gives | The field |
  | --- | --- |
  | nothing, or a value of another kind (said in `invalid`) | stays as it was |
  | `null` | is cleared, a file and an encrypted value too |
  | `""` | is cleared when it is text (`text`, `longtext`, a list of text); any other kind stays as it was |
  | a value of its kind | is that value |

  A required field is never cleared, and an item without one, or without its key, isn't saved. To clear a field, a
  pipeline sends `null`: leaving it out keeps it. What the type doesn't name is the item's, as it came: also a field
  you removed, when a pipeline still sends it (an encrypted one's as plain text, so change the pipeline too).
- **Changing an App with data (M72):** saving an App never changes its data: not from the designer, an import, the
  builder or Restore. A change the data doesn't allow is refused, with the reasons, and nothing is saved:
  - A field with a value in any item can't be removed, and only its `label`, `help`, `required`, `when`, `match`,
    `unique` and `caseSensitive` can change, or an enum get new values. For anything else, add a new field. For
    another name on the pages, change its `label`.
  - A type with items can't be removed or renamed, nor its key or its own `mine` changed.
  - A stage with items in it can't be removed. The first stage can't change while items have none set (they count
    as in the first), nor all stages go while any item has a stage or stage dates.
  - A field or type added under an acronym that items already have has to fit all of them. Over such values, a field
    can't be `mine`, encrypted, a file, an image or a credential.

  Items no longer in their source count too. An import that the data doesn't allow can still be installed as a copy.
- **Updating an App from its example:** an App installed from one of Storm's examples (**Apps → Examples**)
  keeps which example it is, a fingerprint of its file and which of its pipelines each of the example's became, by id.
  When a later Storm brings another version of that file, the App's page says so (an App installed before Storm kept
  the fingerprint has the button without the notice), and **Update from the example** shows what changes, part by
  part, as an import does, before anything is saved. It updates the App as itself (its title and acronym) and the
  pipelines the example's became; a pipeline that is on stays on, one new in the example comes in off. What you
  changed in them yourself is replaced; Restore takes the update back. Nothing is deleted: a pipeline the example no
  longer has is kept and listed, and the update is refused while the new App would break it; one you deleted isn't
  added back. For an App installed before, a pipeline is matched by its acronym in the App, and the update stops
  where one may have been installed under another (Import YAML is then the way).
- **Changing an App's data (M72):** on a paused App's page (below), **Change its data**: a field's values deleted
  (what pipelines wrote and what you set; a field defined inside it stays, and data the App doesn't define goes by its
  name too), a type's items deleted, a type's stage data deleted (the stage and every date), or the items in one
  stage, or with none of their own, moved to another (dated there if they weren't; `moves` doesn't limit you), or a
  field copied to another of its type. The App itself doesn't change: a field emptied so is then removed by an ordinary
  save, and a copy goes to a field the App has already.
  - **Look first:** it says how many items, values and files it changes, and nothing changes. Then your yes does
    exactly that: with the App to itself, it looks again and does nothing if that changed. All of it in one
    transaction, in batches. Deleted data comes back only from a database backup.
  - **Refused** while the App runs, while a run of it isn't over (dry runs too), and while something reads what it
    deletes: a pipeline that wouldn't compile without it, another App that reads it, a page that a save wouldn't change
    by itself (one showing a type's stage). A field's place on its type's pages isn't a use: the save that removes it
    takes it off them. The App's own rules don't count, as it doesn't change: a type's title, a sum's currency, a ref
    from another of its types, its only type. The key can't be deleted, only its type's items.
  - **What Storm can't check:** a pipeline that names the field where the compiler doesn't follow it (a `data.map`
    expression, `llm.extract`'s fields) is named in the preview; it may still read or write it.
  - **Copying a field:** to rename `city` to `town`, add `town` and save, copy `city` to `town`, switch the pages and
    pipelines to `town`, then delete `city`'s values and remove it. The source never changes. What pipelines wrote and
    what you set go each to the same place, as they are (a value you emptied stays emptied, over the pipelines'), and
    to a field only you set, the value shown (yours over the pipelines'). An empty list is no value, as nothing is.
    Each value is read as `data.save` and the forms read it, and only if read back it is the same: a copy never keeps
    part of a value (`012` to a number, a date-time to a date, a long text to a shorter one), so the item is skipped.
    So is one whose target has a value already, so it can be run again, and one with something in the way of a nested
    target. The preview lists what it skips, and why. Neither field is the key or the stage. An encrypted field can't
    be copied (Storm doesn't open it); plain text copied to one is sealed there. A ref goes only to one pointing at the
    same type, a credential only to one for the same host, a file to a file field, an image to either: each way round.
    An item's own file gets a copy of its own, on disk and as the item's; the preview says the space it takes, and a
    copy that fails leaves no file behind.
  - A file goes once nothing in its item names it. No pipeline is told. The App's page lists what was done: when, what
    and how many, never a value.
- **Pausing an App (M72):** **Pause** on the App's page, after it says what that does; **Resume** undoes it.
  - No new run of its pipelines starts, however it would: a button, Run, a schedule, an event, a webhook, Telegram, a
    recipe or `flow.later`. What would have started one is skipped, not kept, as with the kill switch: a webhook's
    sender is still told it was accepted, and a `flow.later` start that falls due is lost. A failed run isn't
    retried. Dry runs still work.
  - Runs already going may finish, also after you approve them. The App's page lists the ones that aren't over, to
    finish or cancel.
  - Its data can't be changed by you (an edit, an addition, a deletion, an upload, a stage moved, a list moved into a
    type), nor by a run that started after it was paused. Each of its pages says it is paused. The App and its
    pipelines can still be edited and saved.
  - A run is of the App its own version names. Resuming turns on no pipeline: each stays on or off as it was.
- **`mine: true`:** a field you set; no pipeline can write it, and every save keeps it.
- **`encrypted: true` (M52):** a secret the App keeps, a token or a password to send elsewhere (a repository's GitHub
  secrets). Only on a `text` or `longtext` field that isn't the key, the title or a currency. It is sealed in the
  database like a credential (design.md §7), for its own data item and field: its form shows *Set, encrypted* with
  **Replace** and **Clear**, never the value; no list shows, searches, sorts, filters or groups by it; every answer of
  the api, a run's page, a gate and Telegram show `***`. In a pipeline it is the sealed value, a handle: `data.read`
  and `{{trigger.item}}` give it, `data.save` keeps it (sealing it again for another data item), `data.map` passes it on
  as it is (sealed), and a save that doesn't
  give it keeps the one there; `null` or `""` clears it. Only `http.request` sends it, in `headers`, `query` or `body` (§4.2); `{{item.value}}`
  anywhere else is refused when the pipeline is saved, and a whole item reaching another step (an LLM's, a
  notification's) shows `***` there. `{{item.value.hash}}` is a keyed hash of the value, usable anywhere: whether it
  changed since it was last sent, without opening it. A `where` or `sort` can't name it. A field with values can't
  become encrypted, nor stop being it (clear them first, or add a new field). `pnpm keys:rotate` and `storm check` cover
  them.
- **`auto: true` on the key (M48):** Storm makes the key (12 letters and digits) when a data item is added, on its list
  or by a pipeline's item without one, so what names it (a task's title) can change. Only on a text key.
- **Versions:** each save of an App is a new version, with what changed. A version that would break one of its
  pipelines (a type, field or name they use gone) is refused, naming each pipeline and why.
- **Restore:** *Restore* on an App's page lists its earlier saves. Choose one to see what it would change, then open
  it as a draft: the App, and its pipelines as they were with it. *Save all* saves it, after its usual checks. Titles,
  acronyms and switches stay as they are, and no data changes: if the data doesn't allow it, the preview says so and *Save
  all* refuses it. Deleted data and deleted pipelines don't come back, and a pipeline that has left the App stays
  where it is. From before Storm recorded which versions belong together, only the App can be restored.
- **A type from a source:** on the App's editor, *Try the source* dry-runs a pipeline and drafts a type from a
  step's items: each field's kind from its values, without the LLM. A draft to rename and trim before saving.

**Pages.** An installed App is a tile on *Home*, the first screen after signing in; it opens on its first page, with
its pages as tabs and a breadcrumb (*Home › App › list › data item*) above them. *Apps* in the top bar (or Ctrl+K) opens
the Start menu over any page: every App, found by typing, each one pinned to the sidebar from there; the sidebar shows
the pinned ones as squares (all of them while there are 8 or fewer and none is pinned). Every type gets a list (a tab) and a page per data item, by default from its fields: the
title, the required fields and the others that fit a row; enum and yes/no fields as filters; text fields searched;
newest first. A field's kind sets its format (money with its currency, an enum as a badge, a url as a link). `pages`
changes them:

```yaml
pages:
  - list: bill
    menu: { label: Bills, icon: receipt }    # its tab; or menu: false (no tab)
    columns: [payee, amount, { field: due, due: { days: 3, unless: { status: paid } } }, status]
    filters: [status, paid]                  # enum and yes/no fields
    search: [payee, reference]               # the fields the search box looks in (default: the text fields)
    sort: -due
    group:                                   # a group per month, its amounts summed per currency
      by: due
      period: month
      totals: [amount, { field: amount, label: Unpaid, when: { status: due } }]
    moves: true                              # the stage moves that are yours, as buttons on each row (Mark paid)
    removed: true                            # a Removed tab
  - list: memo
    layout: { cards: { size: large } }       # cards instead of a table; layout: cards is medium
    columns: [photo, title, tags, "@firstSeen"]
  - view: bill
    sections:                                # or fields: [amount, due, status], without sections
      - { title: Payment, fields: [amount, due, status] }
    history: { collection: bill_amounts }    # a data.history collection, by the data item's key, as a chart
```

- **A column** is a field, or `{ field, label, due }`. `due` (on a date field) puts a badge on it when the date is past,
  today or within `days` (default 3, at most 60), unless the data item is as `unless` says (`{ status: paid }`).
- **`search`** names 1 to 10 fields the list's search box looks in; left out, its text fields (and lists of text).
- **`group.totals`** (up to 4) sums number and money fields per group; `{ field, label, when }` sums only the data
  items `when` says (the unpaid ones).
- **`moves: true`** shows, on each row, the moves of its stage that are yours (`by` includes `me`) as buttons.
- **`layout: cards`** draws the list as cards instead of a table: each data item a card, its first image or
  file column large across its top (an image as its picture, opening the file; a file as its link), the type's title
  under it as the link to the data item, then the other columns in their order, each with its label, as the table
  shows them. `{ cards: { size: small | medium | large } }`: at most 14, 20 or 30rem wide (default medium); as many
  fit across as the screen allows, one on a phone. Search, filters, sort, groups (a heading across the cards), the
  stage buttons and paging are the table's. An item without the image is a card of its text. The App designer's
  Pages tab sets it (*Shown as*).
- **Categories (row 54):** an App's `category` is the group it is shown in on the Apps page, and an example's among
  **Apps → Examples**: free text, a word or a few (at most 40 characters), yours. Apps whose categories differ only in
  case or spaces around them ("Money", "money ") are one group, named as the first of them (by title) writes it; the
  groups are by name, each App in one (a list of tags would put one in several), and a group folds and unfolds by its
  heading (remembered in the browser). Apps without one, or with `Other`, are under Other, last; when none of your Apps
  has one, there are no headings. Storm's own Apps (Topics, Site recipes, Daily digest) are a group of their own after
  them. The designer offers the categories your Apps have as you type; changing one is like changing the title: never
  a change of data. The examples use Money, Home & life, Work, Business, Publishing, DevOps and News & web (a convention, not a
  rule; the starter, Releases to read, is shown first on its own).
- **Icons:** an App's `icon` and a menu's `icon` are one of `list` (the default), `package`, `news`, `rss`, `bell`,
  `tag`, `star`, `bookmark`, `calendar`, `chart`, `world`, `home`, `car`, `book`, `cpu`, `heart`, `briefcase`,
  `receipt`, `cloud`, `lock`.

**Filters and sources (M65).** A list filters by an enum, a yes/no or a ref field (equals), a list's values
(contains: one of the tags; its choices the values in use), or a date (`@firstSeen` too: a day, `2026-11-25`, or a
range, `2026-11-01..2026-11-30`, either end open). Several values of a filter match any of them; filters and search
together match all. Days are counted in the instance's time zone (`TZ`). Each filter is drawn by its field's control
(below), and its choices are made by Storm from the field: an enum's values, a list's values in use with how many data
items have each, the days that have one for a calendar, a select's data items. On the page's own type, a count is of
what the page's other filters and search leave. `filters:` names fields only; `@firstSeen` and `@lastSeen`, not
fields, say theirs there: `filters: [tags, { "@firstSeen": calendar }]` (default a date input). A page's own
`sources:` and `controls:` and a column's `control:` (M65) are refused, saying to set the control on the field. A list
grouped by a list of text (`group: { by:
tag }`) shows a data item under each of its values (a task under each of its tags; spellings without case as one), and
the ones without any under "No tag".

**Through a ref (M68).** A list's columns, `sort` and `group.by` may reach one step through a ref field: `columns:
[note, account.bank, bill.amount]` shows, beside each payment, the bank of the account it is from and the amount of the
bill it pays, headed "Account › Bank" (a column's `label` names it otherwise); `sort: -bill.due_date` and `group: { by:
account.kind }` order and group by them (an enum's groups in its values' order), each in the format of the field it
reaches (money with that data item's currency). The ref may point at a type of the App or at a use (below): of a use,
only a declared field, formatted as the type of the App chosen for it has it, and nothing until one is chosen. A field
that is encrypted, a credential, a file or an image, or is itself a ref (a ref of a ref), can't be shown through a ref,
nor a list of refs reached through; filters, search and totals stay on the type's own fields. A data item that points
at nothing, or at one removed, shows nothing there. In the App designer, a ref field's target's fields are offered in
the pages' column, sort and group pickers ("Bill › Amount"), and the preview shows them from the App's data.

**CSV (M68).** Every list (an App's, and a type's on the Data page) has *Copy as CSV* and *Download CSV*: every row its
tab, search and filters give (not only the page shown; up to the list's 5000), in its order, with a heading of its
columns. Values are as the list shows them: a ref by its title, a stage by its state's title, money with its currency
(`82.40 EUR`), yes/no, a list's values joined, a file by its name, a date as its day (`2026-11-25`), a sealed value
`***`; a grouped list starts each row with its group. UTF-8 with a byte order mark, so a spreadsheet opens it as such;
a value that would start a formula (`=`, `+`, `-`, `@`) is kept as text with a `'` before it. From the api:
`GET /api/apps/:appId/pages/:type?format=csv` (`text/csv`, a download), with the list's `tab`, `q` and `filter`.

**Controls (M76).** How a field is read, entered and filtered is its control, built into Storm and set once on the
field: it is drawn so on every page (a list's column, its filter, a view, a form). Every field has its kind's default
(an enum a badge, a select on a form, a dropdown filter; a list of text comma-separated, typed one per line; a date a
date input), never written. A field writes only a custom one, by its acronym:

| Kind | `control:` | Read | Entered | Filtered |
| --- | --- | --- | --- | --- |
| enum | `buttons` | a badge | a row of buttons | buttons |
| yesno | `switch` | yes / no | a switch | buttons |
| list of text | `chips` | chips | a tag input | chips of the values in use, several at once |
| list of text with `values` | (default) | chips | a checkbox each | chips, several at once |
| list of text with `values` | `buttons` | chips | a toggle button each | chips, several at once |
| date, datetime | `calendar` | the date | a date input | a month with the days that have data items marked |
| ref, list of ref, text | `{ select: … }` | its title | a select of its source's data items | a dropdown of them |

A list of text may give `values:` (1 to 50): its items are only those, picked, never typed (an item with another is
refused, as an enum's is). A `select` takes another data type's data items as its choices, inline:
`{ select: { from, where, sort, display, value, limit } }` (data.read's `where` and `sort`; `display` what each shows,
default its title). On a ref (or a list of ref) `from` is its `to` and is left out: the select narrows its choices
(only the active payees). On a text field `from` is the type, and it holds a field of the chosen one (`value`,
default its key): a category's name without a ref. It reads another App's type only through a use, on its named
fields (M66, below), and never an encrypted field. A calendar's day click filters by it, a second click clears. A
field is filtered once. The filters and the search are kept in the list's link
(`?f.tags=home&f.due=2026-11-25&q=rent`), so a link opens the list already filtered.

```yaml
types:
  memo:
    fields:
      tags: { type: list, of: text, control: chips }                  # chips everywhere; counted on the list
      kind: { type: enum, values: [idea, note], control: buttons }
      skills: { type: list, of: text, values: [go, rust, sql] }       # several of these, picked
      due: { type: date, control: calendar }
      task: { type: ref, to: task, control: { select: { where: [{ field: done, op: eq, value: false }], sort: due } } }
pages:
  - list: memo
    columns: [title, tags]
    filters: [tags, kind, due, { "@firstSeen": calendar }]
```

**Stages, forms and buttons (M32).** A type may have a stage: where a data item is (new, favorite, applied…), moved
only as its `moves` allow and by whom: you on its page (the default), or a pipeline's `data.save` (`by: [me,
pipeline]`, where `me` is you). A new data item a pipeline saves starts at the state its item gives (a
subscription's first email may say it is a trial), else at `initial`. A move a pipeline may not make is said in
`invalid` and the stage stays, so an email re-read never moves a job back. The date each state was first reached is
kept.

**You and pipelines on the same data items (M45).** A data item's form (`form:`) may hold any field but the key and the
stage (default: your `mine` fields). What you set there stays over what pipelines write, until you reset it: the
form shows what the pipeline wrote under it, with *Reset*. `add: true` on a type's list lets you add data items by hand
(*New*: the key and the form's fields) and delete them on their page, while pipelines still add and update them; a
pipeline's `data.save` on such a type can't be `complete`, since what you added isn't in its list. `mine: true` stays
the guard for what only you write: a field (no pipeline can write it, and every save keeps it) or a whole type (you
add, edit and delete its data items, pipelines only read it).
Buttons start pipelines: a list's (a manual or scheduled one), a data item's (one triggered by `{ on: entity.action }`,
with the data item), shown only while its `when` holds.

```yaml
types:
  job:
    key: url
    stages:
      field: status
      initial: new
      states: [new, favorite, applied, interview, rejected]
      titles: { favorite: Shortlisted }      # what you read for a state (default made from it)
      moves:
        - { from: new, to: [favorite, applied, rejected] }
        - { from: [applied, interview], to: [interview, rejected], by: [me, pipeline] }
    fields:
      url: { type: url, required: true }
      comments: { type: longtext, mine: true }
  company:
    mine: true                               # you write it; its email may be a side effect's target
    key: name
    fields: { name: { type: text, required: true }, email: { type: email } }
  task:
    key: title
    fields: { title: { type: text, required: true }, due: { type: date }, done: { type: yesno } }
pages:
  - form: job
    fields: [comments]
  - list: task
    add: true                                # New on the list; a pipeline from Telegram adds them too
  - form: task
    fields: [due, done]
  - view: job
    actions:
      - { label: Apply, run: job_submit, when: { status: favorite }, confirm: "Apply to this job?" }
  - list: job
    actions: [{ label: Check now, run: job_search_collect }]
```

A target (an address to send to) never comes from a type pipelines write, even a data item you added by hand to one;
from a `mine` type it may.

A list can also draw a `data.history` collection keyed by its data items above it (`chart: { history, label?, stepped? }`,
the collection by its acronym; the five with the highest latest value).

**Reports.** A `report:` page counts a type's data items over a period, picked on the page from `periods` (in days; the
first is shown first, *All time* is always offered). A data item is in the period by its `date`: a date field, or
`@firstSeen` (the default) or `@lastSeen`. Each tile measures one thing, of the data items `when` says: `count: true`,
`sum: <field>` (a number or money field; money per currency), or `reached: <state>` (or a list: any of them), which
counts the data items that were ever at that stage, wherever they are now. `of: <tile>` also shows a tile as a share of
another (counts and number sums, not money). A trend draws a measure over the period, a point per `day`, `week` or
`month` (default `week`). Left out, `periods` is `[30, 90, 365]`. A table shows tiles again (`columns`), a row per
value of a field, the most first (an enum's in its order), or
per band of a number field (`bands`, their lower bounds). A report reads a type's newest 5000 data items, removed ones
included, and is a tab after the App's lists.

```yaml
pages:
  - report: job
    menu: { label: Job report, icon: chart }   # default: "Job report"
    date: "@firstSeen"
    periods: [90, 30, 365]
    tiles:
      - { label: Found, count: true }
      - { label: Applied, reached: applied }
      - { label: Replied, reached: [responded, interview, offer, rejected], of: Applied }
      - { label: Spent, sum: fee, when: { source: board } }
    trends:
      - { label: Found, count: true, every: week }
    tables:
      - { by: score, label: By score band, bands: [80, 60, 40, 0], columns: [Found, Applied, Replied] }
      - { by: source, columns: [Found, Applied] }
```

**From a sentence (M34).** The pipeline builder proposes a whole App ("I'm looking for a job", "keep my bills") with
its pipelines, as one proposal to review and save together; *Describe a change* on an App's page asks it to change
one ("add a rating to jobs"), shown as what changes in the App and in each pipeline. It starts a type from the
schema.org type that means the same and, after a dry run, drafts it from what the source really gave. **In the data,
not in the types** on an App's page lists the fields its data items have that their type doesn't name, with *Add to the
type*.

Ready-made Apps in [examples/apps/](../examples/apps/): Job Search, Bills, Prices, Releases, Tables, Trips, Clients, Apartments, Orders, Subscriptions, Car, Server ops, Tasks, Memos, Papers, Lockbox, Follow-ups, Meetings, Quotes, Hiring, Tenders, Announcements, Newsletter. Job Search
([examples/apps/job-search.yaml](../examples/apps/job-search.yaml)) is filled by a job_board pipeline
([job_board](../examples/apps/job-search.yaml): `browser.extract` with a recipe like
[recipes/example-jobs.yaml](../recipes/example-jobs.yaml), the agencies skipped, the rest scored, then `data.save` with
`type: job`) and by [application_replies](../examples/apps/job-search.yaml). Save the App before its
pipelines.

**An App with its pipelines in one file.** **Export YAML** on an App writes this, and **Import YAML** reads it:

```yaml
app:
  title: Lockbox
  description: GitHub variables and secrets, kept here and synced when you press Sync
  icon: lock
  setup:                     # what to set up first: the checklist on the App's page (without it: what its steps need)
    - { kind: entities, type: github_owner, label: "A GitHub owner with its token" }
    - { kind: entities, type: entry, label: "Your variables and secrets, and a Bundle to send them" }
types: { ... }
pages:
  - view: bundle
    actions:
      - { label: Sync, run: sync }     # a pipeline of this file, by its key: its acronym
pipelines:
  sync:
    title: Sync              # its title; its key is its acronym
    trigger: { on: entity.action, type: bundle }
    steps: [ ... ]
```

`setup` lists up to 10 things, each with a `label`: `email` (an email account), `google-calendar`, `telegram`, `llm`,
`recipe` (with `name`: a site recipe it reads) and `entities` (with `type`: data items of one of its types you add first).

A pipeline's key is its acronym (`compare-favorites` is read as `compare_favorites`): a button's `run:`, a
`run.finished` trigger's `pipeline` and a `flow.later` step's `pipeline` name it by it, and the import holds it there by
id. `app:` also takes the App's `needs` (its slots, §2.6). The App's acronym (`acronym:` under `app:`, else made from
its title) is written into the App, and its pipelines belong to it by it; a copy gets a free one (`lockbox_2`), which you
may change before Import (one of yours already has it: refused). A pipeline's
acronym is free among all of your pipelines, so one taken already gets a free one (`sync_2`) and what in the file names
it follows; one that replaces a pipeline of yours keeps that one's. A pipeline is saved under its own `title` (titles may repeat).
Before Import, the check lists what the file names outside itself (another App's pipeline, another App's type a use reads) and what of yours each is: Import binds it so, by id. One that is none of yours starts nothing, or
reads nothing, until you choose one.

**Naming another pipeline.** A reference (a button's `run:`, `run.finished`'s and `flow.later`'s `pipeline`) is a
pipeline's acronym: bare, it is one of the same App (every pipeline is in one); `app/pipeline` names another App's (`bills/due_soon`). Acronyms never change, so a new
title changes no reference. Once saved, each is held by its id (M72-T10); one that was no pipeline when it was saved
starts none until you choose one, and a save that would bind it to one that is there now asks first. An App without
`setup` (one made in the chat or by hand) still gets a checklist, from what its
pipelines' steps need: an email account, Google Calendar, Telegram, the LLM, each recipe they read. The chat's proposal
says it before the App is saved. Files with an App and its pipelines as documents with `---` between them still import.

**Designed with an AI client (M82).** An AI client with an access token's **Design Apps** right writes this file with you and checks it as Import would (`check`, the import check without its save), from Storm's own steps, formats, rules and example Apps; you import it. See [api.md](api.md#designing-an-app-with-an-ai-client).

Pipelines that depend on each other belong in the same App file, linked by their keys. A link to another App's pipeline
is `app/pipeline`, and Storm holds it by id once both exist. A pipeline that connects to nothing is in a small App of
its own (M77).

**Another App's data (M66).** A type belongs to the App that defines it: only that App changes its fields and stages,
and only its pipelines write it. Another App may read it by declaring it under `uses:`, at the top of its file, under an
acronym of its own:

```yaml
uses:
  bill:                                   # this App's acronym for it
    from: { app: bills, type: bill }      # the App, by its acronym, and the type it is
    fields: [issuer, amount, currency, due_date, month]
    help: Your bills, for the monthly expense report
```

- **Which App fills it** is your choice, kept by id: on install, the App and type `from` names fill it when exactly one
  App of that acronym has that type with the fields; otherwise the App's page (**Data it reads from other Apps**) offers
  every type of your other Apps that fits, and the App's checklist waits for it. Renaming the App it comes from keeps
  it; deleting that App, or removing one of the fields, leaves it to choose again.
- **The App it comes from says so first:** its design's check lists the Apps that read a type or field a change
  renames, removes or encrypts (*Report reads its Bill (issuer, amount): it has no field "amount"*), and Save asks
  before going ahead; deleting it lists the Apps that read it. The map of an App that uses another's type draws the
  use beside its types, with where it comes from and what reads it.
- **Only the named fields** are read; name the key or the stage's field too when you need them. Never an encrypted,
  credential, file or image field: such a type doesn't fit.
- **Reads only:** `data.read { type: bill }` reads it, `where` and `sort` on its named fields. A change to another
  App's data item goes through that App's own pipelines: `data.save` and `data.dedupe` refuse a use.
- **Not chosen yet, or no longer fitting** (a field removed or made encrypted in the other App): `data.read` fails,
  saying so, and reads nothing. With `optional: true` the App works without it: not chosen, `data.read` gives no
  items and the checklist doesn't wait for it (Papers reads your Bills App's bills this way, when you have one).
- **Not a target, unless it is yours there:** what a use holds isn't a recipient, an address or a check's address in
  this App, whoever wrote it there; except a field it lists under `mine:` (`mine: [email]`, one of its `fields`), as a
  type of mine's are: `{{item.email}}` over its items may be `email.send`'s `to` or a check's address. Only a type where
  that field is mine (you typed it on its form) fits, checked at every run and when the other App changes: a Person's
  email you typed in Contacts may be Newsletter's recipient, an address a pipeline wrote there never.
- **On pages:** a field may point at a use (`bill: { type: ref, to: bill }`), and a field's `select` may read one
  (M76: `control: { select: { sort: due_date } }` on that ref, or `{ select: { from: bill, value: issuer } }` on a
  text field), on its named fields only: its choices on a form, its filter's values and the title shown for it are the
  chosen App's data items, and a save checks the bill is there. A ref, or a text field's select of a use that doesn't
  name its `value` and `display`, needs the chosen type's key and title among
  the use's fields (a ref holds the key and shows the title): a type without them doesn't fit. A ref to a use can't
  `match`, and a related list doesn't group by one. Not chosen, a page shows nothing of it: no choices, empty sources, a
  saved ref by its key. M68: a list shows, sorts and groups by a named field of the bill its ref points at
  (`columns: [note, bill.amount]`, *Through a ref* above).
- **Its acronym** can't be one of the App's own types: when the App has a `bill` of its own, call the use `bills_bill`.

Where several Apps' types appear together, a type is shown as *App › Type*.

**Sizes.** An App has at most 20 types, 40 pages and 10 uses; a type at most 60 fields and a stage 20 states. A list
page shows at most 8 columns, 6 filters and 4 buttons; a data item's page at most 6 buttons, 6 sections and 4 related
lists; a report at most 6 periods.

---

### 2.6 Credentials and settings: slots, never names (M50)

A pipeline never names one of your credentials. `{{cred:github}}` is its **slot** `github`, and you choose which of
your credentials fills it, by id: two installs of an App can use two GitHub tokens or two databases, and renaming a
credential breaks nothing. A setting (`{{setting.repository}}`) is a slot filled with text you type, so an App
installed twice can watch two repositories. When one install needs many (a token per GitHub owner), keep them as rows
instead, in a credential field (§2.5): Lockbox and Server ops do.

```yaml
needs:
  github: { kind: credential, type: api_key, for: api.github.com, label: "GitHub, to open issues" }
  repository: { kind: text, label: Repository, example: me/infra }
steps:
  - id: issue
    type: http.request
    with:
      method: POST
      url: "https://api.github.com/repos/{{setting.repository}}/issues"
      headers: { Authorization: "Bearer {{cred:github}}" }
      body: { title: "The nightly backup failed" }
```

- **`needs:`** on a pipeline, or on an App (its pipelines share them; each install fills its own): `kind: credential`
  (`type`: password, api_key, database, oauth_token, storage_state, totp_seed; `for`: the host it is for),
  `kind: text` (`example`; `default`: what it is while you haven't typed one), `kind: email`: one of your email accounts (§4.4), or `kind: google` (`uses`: calendar,
  drive): one of your Google accounts allowing them (§4.5). An account slot is the default account until you choose. A
  slot a step uses without one is added from where it is used: a database for `db.query`'s connection, the host of an
  address written in the step, an email or Google account for an email or calendar step's `account: <name>`, and text
  for `{{setting.<name>}}`. At most 20 slots; `account: topics` (every mailbox the topics read) only on `email.fetch`.
  `help` (any slot, up to 1000 characters) says what it takes to fill it, a token's permissions or where to make one:
  shown under the slot and on the form that adds a credential for it.
- **Filling them:** the **What it needs** card on the pipeline's page (its own slots; its App's are shown and filled on
  the App's page, once for all its pipelines), on the App's page, and in the builder's chat once a proposal is saved.
  Each credential slot offers only your credentials that fit (its type, the host it is for), or **Add a new one**,
  which opens the credential form with that kind and host filled in and chooses it once stored. When a pipeline or an
  App is saved, a slot exactly one of your credentials fits is filled with it; one that two fit waits for you. The api:
  `GET` and `PUT /api/pipelines/:id/bindings`, `/api/apps/:id/bindings` (`{ slot: { credentialId } }`, `{ slot: { text } }`,
  `{ slot: { emailAccountId } }`, `{ slot: { googleAccountId } }`, null clears one).
- **To the App:** on a pipeline in an App, **To <App>** next to one of its own slots makes it the App's: the App gets
  the slot, the pipeline a version without it, and what filled it goes along (unless the App's is filled already),
  so the App's other pipelines can use it too.
- **On the step cards** you pick one of your credentials that fits the step (a database for `db.query`, one allowed on
  the address's host for an API): the step gets a slot named for what it is for (`database`, `github`), filled with
  your choice when you save. You never type `{{cred:…}}`, and the builder never names a credential: it writes slots,
  and puts one several of an App's pipelines use on the App.
- **Kept filled:** a pipeline with a slot empty can't be switched on (it says which); an installed example's checklist
  lists them. Of its App's slots, a pipeline shows and waits for only those its steps use (`{{cred:…}}`, `{{setting.…}}`,
  an `account`): Server ops' Check monitors runs without the database only Database check reads, and the checklist says
  which pipelines an App's slot is for. A slot renamed in a new version keeps its credential when it asks for the same. The Credentials page
  shows where each credential is used, and deleting one in use names what loses it. A copy or an export carries the
  slots, never what fills them.
- **At run time** a slot without a credential, or a setting not set, fails the step saying which and where to set it. A
  credential still goes only to its allowed hosts, whatever slot it fills.

## 3. Triggers: what starts a pipeline

| Trigger | Starts when | `{{trigger.*}}` holds |
| --- | --- | --- |
| `manual` (default) | You press Run, or send `/run` with its title or acronym on Telegram | — |
| `{ schedule: "0 8 * * 1-5", tz: Europe/Sofia }` | A five-field cron time, in `tz` (default: the server's time zone) | — |
| `{ on: run.finished, pipeline: bills, status: [FAILED] }` | The pipeline it names by acronym (held by id once saved: §2) ends a run (default: only `DONE`) | `runId`, `pipeline`, `status`, `summary` (for a failed run, the step and its error), `outputs` |
| `{ on: recipe.broken, site: jobs.example.com }` | A browser recipe stops matching its site | `site` (the recipe's), `recipe` (its acronym), `version`, `reason`, `fixProposed` |
| `{ on: email.classified, label: [interview] }` | An `email.classify` step labels an email | `label`, `reason`, `message` (the email) |
| `{ on: flow.later }` | Another pipeline's `flow.later` fires | `data`, `key`, `scheduledAt`, `scheduledByRunId` |
| `{ on: entity.changed, type: job, field: salary, stage: interview }` | A data item of the pipeline's App is added or changed, by another pipeline or by you (`type`, `field` and `stage` by their acronyms; `field`: only changes of it; `stage`: only a move into that state) | `app`, `type`, `key`, `item`, `before` (null when added), `changed` (field names), `by` (`pipeline`, `me`, or `token`: a program with one of your access tokens, M81, with `token`: its `id` and `name`), `stage` (`from`, `to`, or null) |
| `{ on: entity.action, type: job }` | A data item's button on its page (`type` by its acronym) | `app`, `type`, `key`, `item`, `action` |
| `{ on: telegram.command, command: task, description: "Add a task" }` | You send `/task Buy milk` to the Storm bot, maybe as a photo's or a file's caption (M49). Only while the pipeline is on; a command is one pipeline's (switching on a second with it is refused, with a name to use instead); it is in the bot's menu with its `description`. Never one of the bot's own (`/run`, `/inbox`, …). M80: when its App is on an App bot of its own (Settings → Telegram → Bots), it is sent there instead, and the Storm bot says so; there a message or a file without a command starts the bot's default command, all of it as `text` | `command`, `text` (what follows it: data, never a target), `file` (a photo or file sent with it, for `file.keep`'s `telegram`; null without one), `messageId`, `sentAt` |
| `{ webhook: hmac-sha256 }` or `{ webhook: token }` | An HTTP call from the internet (GitHub-style signature, or a bearer token) | `body`, `event`, `receivedAt` |

Only an email's own addresses (`email.classified`) may be used as targets of a side effect. Webhook bodies,
`flow.later` data and data items pipelines write are never trusted as targets; a data item of a `mine` type is.

---

## 4. The step catalog

Each step lists what it does, its main inputs (defaults in brackets) and its outputs. Marks:

- ⚡ **side effect**: sends or submits something outside Storm; always behind a gate, never retried.
- 🧠 **LLM**: costs LLM tokens; the monthly budget applies.
- 🖥️ **browser**: needs the self-hosted browser; not available in the multi-user product.

### 4.1 Data

#### `data.dedupe`
Removes items whose `key` repeats, keeping the first. With `againstType: job` (a type of the pipeline's App, by its acronym, M33) it
also drops the items already kept as data items of it, so each comes through once (`againstCollection` is retired,
§2.4).
- In: `from` (list), `key`, `againstType` (optional).
- Out: `items`, `duplicates` (how many were removed).

```yaml
- id: fresh
  type: data.dedupe
  with: { from: "{{search.items}}", key: url, againstType: job }
```

#### `data.filter`
Keeps the items that match **every** condition. Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `in`, `nin` (not one of a list's values).
Fields can be dotted paths. `contains` finds text in text without case, and a value in a list exactly (in `data.read`,
a list of text's value without case, unless the field is `caseSensitive`).
- In: `items`, `where` (list of `{ field, op, value }`).
- Out: `items`, `removed`.

```yaml
- id: good
  type: data.filter
  with:
    items: "{{score.scored}}"
    where:
      - { field: score, op: gte, value: 70 }
      - { field: location, op: contains, value: Remote }
```

#### `data.save`
Saves items as data items of `type` (a type of the pipeline's App, by its acronym, §2.5), by the type's key, and says
what changed since the last save; each field as its kind, your (`mine`) fields never written. `changed` compares
`fields` (default: all); `complete: true` means the items are the whole list, so saved items missing from it go to
`removed`. `collection` and `key` are retired (§2.4).
  An item's keys fill the fields of exactly those names (M74-T4b2); a key of another shape fills nothing and is kept
  as it came, and where it would be a field's (`dueDate` for `due_date`) the item's `invalid` problems say so:
  `due_date isn't given: the item has "dueDate"; map it to due_date before the save (data.mapTo)`. The key field given
  only so: the item isn't saved.
  `stage` (M33) moves every item to that stage, as the type's moves allow a pipeline (`stage: skipped` for the agencies).
  All its items or none (M72). It never runs during a save of the App: one waits for the other, and it saves by the
  App as it is then; after a wait of 11 minutes it fails, with nothing saved (a save of an App takes 10 at most).
  Meanwhile its run is one of the few that run at once, so others may start later. An edit of yours isn't lost.
- In: `items`, `type`, `fields`, `complete` [false], `stage`.
- Out: `saved`, `created`, `skipped`, `added` (new), `changed` (with `before`/`after`), `removed`, `invalid` (`key`,
  `saved`, `problems`). In a dry run nothing is saved: `preview` says so first, and the counts are what
  a run would save.

```yaml
# Only new releases continue to the LLM and to you (the Releases App's release type, keyed by id)
- id: seen
  type: data.save
  with: { items: "{{feeds.items}}", type: release, fields: [title] }
- id: summary
  type: llm.summarize
  when: "{{seen.added}}"
  with: { content: "{{seen.added}}" }
```

#### `data.read`
Reads data items of a type of the pipeline's App (by its acronym, §2.5) as items, your (`mine`) fields included. Or
another App's type the App uses (`uses:`, by the use's acronym, §2.5): from the App you chose for it, only the fields the use names, never a target.
- In: `type`, `where` (as `data.filter`, on the type's fields), `sort` (`"-salary"`, `"@firstSeen"`), `limit` [100],
  `removed` [false: the removed ones instead], `stageDates` [false: with stages, each item's `@stages`, when it
  first reached each stage the type has, e.g. `{ applied: "2026-11-02T09:00:00.000Z" }`; sort and filter on it as
  `@stages.applied`;
  `data.save` never keeps an `@` name].
- Out: `items` (typed by the type: `{{item.salary}}` is checked), `count` (matching, before `limit`).

```yaml
# Every Monday: your favourite jobs, the best paid first
- id: favourites
  type: data.read
  with: { type: job, where: [{ field: favorite, op: eq, value: true }], sort: -salary, limit: 10 }
```

#### `data.history`
Keeps a number per item over time (a price, a count) and adds a `history` object to each item: `previous`, `change`,
`changePct`, `min`, `max`, `count`, `direction` (`new`, `up`, `down`, `same`), `lowest`, `usualChange` (the median
change between the earlier values, once there are 3), `vsUsual` (this change ÷ the usual one: `3` is three times
the usual growth), `median` (of the earlier values kept, once there are 2) and `vsMedian` (this value ÷ the median:
`1.3` is 30% above the usual; M71, the Bills App's "higher than usual" with `keep: 7`). The value can be text such as
`"1 299,00 €"`. Its `collection` is an acronym (§2.4: the first run that records into it makes it).
- In: `items`, `collection`, `key`, `value` (the field with the number), `keep` [60].
- Out: `items`, `recorded`, `unreadable`.

```yaml
- id: prices
  type: data.history
  with: { items: "{{list.items}}", collection: prices, key: url, value: price }
- id: cheaper
  type: data.filter
  with: { items: "{{prices.items}}", where: [{ field: history.direction, op: eq, value: down }] }
```

#### `data.map`
Reshapes JSON into `items` with a [JSONata](https://jsonata.org) expression: for an API whose answer isn't a list of
objects. A list of objects becomes the items, one object a single item, anything else `{ value }`. It reads only its
input (no network, no code) and is stopped after a second; a mistake in the expression shows when you save the
pipeline.
- In: `from` (the JSON, e.g. `{{forecast.json}}`), `expression`, `maxItems` [500].
- Out: `items`, `value` (the expression's result as it is).
- `{{` starts a reference, so write an object inside an object as `{ {` with a space.
- `$today` is today's date (`YYYY-MM-DD`) in Storm's time zone, the one its schedules keep (M73-T4), and `$time` the
  time of day there (`HH:MM`). `$now()` is the instant, in UTC, so a date cut from it is UTC's (just after midnight
  here, still yesterday there). Compare a date with `$today` (`return_by >= $today`), and a date and time written
  without an offset with `$today & "T" & $time` (`$day & "T09:00" > $today & "T" & $time`). All three are of one
  moment, the step's.

```yaml
# Open-Meteo answers with parallel arrays: hourly.time[] and hourly.temperature_2m[]
- id: hours                      # one item per hour
  type: data.map
  with:
    from: "{{forecast.json}}"
    expression: '$map(hourly.time, function($t, $i) { { "time": $t, "temp": hourly.temperature_2m[$i] } })'
- id: next12h                    # or one item: the lowest of them
  type: data.map
  with: { from: "{{forecast.json}}", expression: '{ "place": "Sofia", "min": $min(hourly.temperature_2m) }' }
```

#### `data.mapTo`
Puts items of another shape (an API's answer, a database's rows, a feed's items, an llm step's values) onto a data type
of the pipeline's App (M75): for each field of the type, the path of its value in an item. Written from the type's
side; nothing guessed, nothing computed (a sum, a join or a condition is `data.map`'s). It only maps: the read before
it (`http.fetch`, `db.query`, ...) reads.
- In: `items` (e.g. `{{fetch.items}}`), `type`, `fields` (each field by its path).
- A path: keys with dots (`issuer.legalName`), an element by index (`lines[0].amount`), every element (`labels[]`,
  once, only for a list field: one value from each).
- Each value is read as its field's kind, by the rule `data.save` has (`"84.20"` a number, `"no"` for yes/no). A field
  whose value isn't there, or is null or empty, is left out, so a save keeps what it had. An item whose key or a
  required field is missing, or whose value isn't its kind, is left out and said in `invalid`, never saved by a guess.
  When no item has the key's path, or a required field's, the answer has most likely changed shape: the step fails,
  saying which, rather than leaving out every item (M75-T3: *the answer can't be read*). A run says how many items
  its mappers left out.
- Checked when the pipeline is saved: each name a field of the type, never one of yours (`mine`), its stage, a file or
  a credential; each path a path; the key mapped (unless Storm makes it, `auto`); the type the App's own, not a use
  (M66) or a type of yours. Its items have the fields it maps, by their kinds, so `{{item.<field>}}` over them is
  checked too, and a field renamed or removed in the type shows, before the App is saved, as the pipeline it would
  break. What it maps is outside data: never a side effect's target.
- Out: `items` (in the type's shape, for `data.save`), `invalid` (`index` in `items`, `key` when it was read,
  `problems`).
- On the editor's cards, *Map onto* opens its mapper (M75-T2): the type's fields on the left, each with its path (one
  it can't map says why); a sample item as a tree on the right, where a value clicked is the path of the field picked
  (for a list field, every element's). The sample is what `items` names in the last *Try up to here*, or JSON you
  paste, kept in the browser only, never saved. Under them, the sample's items as the type's pages show them, each
  field by its control, the ones left out with why, and the paths none of them has (the step would fail). It writes
  `fields` into the YAML, in the type's order.
- The builder maps outside data onto a type with it (M75-T5), and asks you first whether to propose the mapping or
  leave it to you. Its `draft_type` gives each field's path in a dry run's items, with the type it drafts. A proposal
  lists each mapper field by field (`due_date ← dueDate`), to check before you save; once saved, *Open its mapper*
  opens it on the pipeline's editor.

```yaml
- id: fetch
  type: http.fetch
  with: { url: "https://api.example.com/bills", headers: { Authorization: "Bearer {{cred:billing}}" }, itemsAt: data }
- id: bills
  type: data.mapTo
  with:
    items: "{{fetch.items}}"
    type: bill
    fields:
      bill_key: id
      issuer: issuer.legalName
      amount: total.amount
      currency: total.currency
      due_date: dueDate
      tags: "labels[].name"
- id: save
  type: data.save
  with: { type: bill, items: "{{bills.items}}" }
```

#### `data.alert`
Tells once when a number crosses a line, and once when it is back. Each item's `value` is checked against `below` or
`above`; what is past the line is remembered between runs (per pipeline, step and `key`), so an hourly check sends
one message per cold spell, not one an hour. `clearAt` is where it counts as back (default: the line itself); set it
a little further so a value going back and forth isn't told every time. A dry run remembers nothing.
- In: `items`, `key` (what is measured, e.g. `place`), `value` (the field with the number, dotted paths work),
  `below` or `above`, `clearAt`, `label` (the field naming an item in `text`; default: `key`).
- Out: `crossed` (past the line in this run), `cleared` (back in this run), each with `alert` (`value`, `line`,
  `since`); `active` (how many are past the line now); `text` (a line each, e.g. `Sofia: 9.4, below 10` or
  `Sofia: back to 12.5`); `unreadable`.

```yaml
- id: cold
  type: data.alert
  with: { items: "{{next12h.items}}", key: place, value: min, below: 10, clearAt: 12 }
- id: tell
  type: notify.telegram
  when: "{{cold.text}}"
  with: { text: "{{cold.text}}" }

# Faster than usual: data.history's vsUsual, told over 3 times the usual growth, back under 1.5
- id: fast
  type: data.alert
  with: { items: "{{trend.items}}", key: table, value: history.vsUsual, above: 3, clearAt: 1.5 }
```

### 4.2 The web without a browser

#### `http.fetch`
Reads addresses with a plain GET (no cookies, no browser). RSS/Atom becomes `items` (title, url, published, summary,
id, source). JSON is `json`; a list (or the list at `itemsAt`) also becomes `items`. Anything else is `text`. A page
that hasn't changed since the last read (ETag / Last-Modified) is not downloaded again. An answer without what
`itemsAt` names, where it isn't a list, or that isn't JSON fails the step (M75-T3: *the answer can't be read*): most
likely it has changed.
- In: `url` or `urls` (up to 25), `headers`, `query`, `itemsAt`, `maxItems` [100], `maxKb` [1024],
  `timeoutSeconds` [20], `answerStatuses`.
- Out: `items`, `json`, `text`, `documents` (status, title, … per address).
- The host must be in `policy.allowedDomains`. On the step cards, a host that isn't has an **Allow** button, and the
  sites a pipeline may read are listed above its steps.
- **Addresses you typed (M59-T6)**: a `url` that is exactly a field of yours in an App, such as a Feed's url read with
  `data.read` and given as `{{item.url}}` in a `forEach` over its items, is read on its own host without listing it in
  `allowedDomains`. It is still never a private, local or tailnet address, and a redirect to another site still needs
  `allowedDomains`. A url built from such a field, or from anything a pipeline wrote, isn't widened.
- **A status that is an answer (M84-T2):** an answer other than 2xx fails the step (*the request failed*, or *the
  credential doesn't work* for 401 and 403), unless its status is in `answerStatuses`: a 4xx that means something, such
  as a registry's 404 for a domain that is free (`answerStatuses: [404]`). Then its document has that `status`, no
  items, empty `text`, and the body as `json` when it is JSON (and whole); it is never cached, so the next read asks
  again. Only 4xx statuses, never 401, 403, 407 or 429 (the credential's and the rate limit's always fail), and a 5xx
  never: the compiler refuses them when the pipeline is saved. With `urls`, each address's document says how it
  answered.
- **API keys**: put `{{cred:name}}` in `headers` or `query` (never in the url). Add the key on the Credentials page as
  kind *API key*, with the API's host as its allowed host. It is sent only there (a redirect to another host fails the
  step), the read isn't cached, and if the API echoes the key back it shows as `•••`.
- **An App's credential or encrypted field (M57)** goes in `headers` or `query` too, as `{{owner.value.token}}`:
  opened only as the read is sent, a credential only to the hosts it allows (each redirect too); never cached.

```yaml
policy: { allowedDomains: [api.example.com, api.github.com, api.openweathermap.org] }
steps:
  - id: tickets
    type: http.fetch
    with: { url: https://api.example.com/v1/tickets?state=open, itemsAt: data.items }

  # With a key: a Bearer header, or a query parameter
  - id: repos
    type: http.fetch
    with:
      url: https://api.github.com/user/repos?sort=pushed
      headers: { Authorization: "Bearer {{cred:github}}", Accept: application/vnd.github+json }
  - id: weather
    type: http.fetch
    with:
      url: https://api.openweathermap.org/data/2.5/forecast?q=London&units=metric
      query: { appid: "{{cred:openweather}}" }
      itemsAt: list
```

#### `http.request` ⚡
Changes something at an API: one `POST`, `PUT`, `PATCH` or `DELETE`, with `body` sent as JSON. It waits at its gate,
which shows the method, address, headers and body, until you press Act. The address's host must be allowed (a literal
address joins the pipeline's allowed domains, or you approve a new one at the gate); never a private or VPN
address, and a redirect isn't followed. An API key goes in `headers` or `query` as `{{cred:name}}`, as in `http.fetch`.
A header whose value the data doesn't have (`{{item.authorization}}` left empty) isn't sent (M58). An answer other
than 2xx fails the step with its status.
- **An App's encrypted field (M52)** goes in `headers`, `query` or `body` as `{{item.value}}`, alone or inside text
  (`"token {{item.value}}"`). The gate shows `***`; the worker decrypts it only once you press Act and sends the real
  value; an answer echoing it shows `***`. An edit at the gate that leaves `***` keeps the value. With a transform
  (§2.1), `{{item.value | sealedBox: key.json.key}}` sends it sealed to an API's public key instead (GitHub's secrets),
  `{{item.value | base64}}` as base64.
- **An App's credential field (M57)** (`{{owner.token}}`, from `data.read` or a trigger) is sent the same way: the
  worker opens the credential it names only for the request's host, which the credential must allow; else the step
  fails and nothing is sent.
- In: `method`, `url`, `headers`, `query`, `body`, `timeoutSeconds` [20].
- Out: `status`, `json` (when the answer is JSON), `text`.

```yaml
# A GitHub issue when Release watch fails
title: Release watch failures
trigger: { on: run.finished, pipeline: release_watch, status: [FAILED] }
steps:
  - id: issue
    type: http.request
    with:
      method: POST
      url: https://api.github.com/repos/<owner>/<repo>/issues
      headers: { Authorization: "Bearer {{cred:github}}", Accept: application/vnd.github+json }
      body: { title: "Storm: {{trigger.pipeline}} failed", body: "{{trigger.summary}}", labels: [storm] }
```

#### `http.session`
Logs in to an API for this run (M59-T8): one `POST`, `body` sent as JSON, then the answer's fields named in `keep`,
each sealed for this run and this host. Bluesky's way: a session from your handle and an app password, then each
request with its token. No gate: it changes nothing anyone sees, and it runs in a dry run too, so *Try* shows the next
request as it would be sent.
- **What it sends is yours.** In `headers` and `body`, only literals, fields of a type of mine (`{{item.handle}}` over
  `data.read`'s items, or a `data.map` of only such), settings, and a secret: an encrypted field or a credential field
  (opened only as it is sent), or `{{cred:name}}` in `headers`. Outside data, another step's output or LLM text is
  refused, and so is a login without a secret (also at run time, when a `data.map` hid it): nothing is sent.
- **What it keeps is sealed.** Only the fields `keep` names, each `***` wherever it is shown (the run, a gate, *Try*);
  the rest of the answer (an email, a refresh token) is never kept. A kept field goes only into `http.request`'s or
  `http.fetch`'s `headers` or `query` (`Authorization: "Bearer {{session.accessJwt}}"`), only to the host that gave it
  (another host is refused before anything is sent) and only in this run.
- Only hosts in `policy.allowedDomains`, never a private or VPN address. Its failures say their kind: a wrong
  password is `auth`; an answer without a field to keep, or not JSON, is `shape`. It is in the outside requests' log
  like any request (method and path, never the body).
- In: `url`, `headers`, `body`, `keep` (1 to 5 of the answer's top-level fields), `timeoutSeconds` [20].
- Out: each field of `keep`, sealed.

```yaml
# A post to Bluesky: a session from the account's app password, then the post with its token
policy: { allowedDomains: [bsky.social] }
steps:
  - id: accounts
    type: data.read
    with: { type: bluesky, limit: 1 }
  - id: account
    type: data.map
    with: { from: "{{accounts.items}}", expression: "$[0]" }
  - id: session
    type: http.session
    with:
      url: https://bsky.social/xrpc/com.atproto.server.createSession
      body: { identifier: "{{account.value.handle}}", password: "{{account.value.app_password}}" }
      keep: [accessJwt]
  - id: post
    type: http.request
    with:
      method: POST
      url: https://bsky.social/xrpc/com.atproto.repo.createRecord
      headers: { Authorization: "Bearer {{session.accessJwt}}" }
      body: { repo: "{{account.value.handle}}", collection: app.bsky.feed.post, record: { text: "Hello" } }
```

#### `http.check`
Whether a web address answers (an uptime monitor, M47): `state` up or down, the HTTP `status`, `ms` to the answer, and
for https the certificate's expiry. Up: the status is `expect`, else any 2xx or 3xx; redirects are followed (each
address checked again), at most 5. It never fails the step: a timeout, a refused connection or a bad certificate are
`down`, with the `error`. It never reads the page, but for `match`: a JSONata expression (as `data.map`'s, with its
limits) over the page's first 64 KB, read within the same `timeoutSeconds`. In it `$` is the page as JSON (undefined
when it isn't JSON) and `$text` the page as text; an answer up by its status is up only when it gives `true`:

| The page must | `match` |
| --- | --- |
| say a field's value | `status = "ok"` |
| contain a text | `$contains($text, "pong")` |
| keep a number under a line | `queue.depth < 100` |
| say it, whatever the case | `$lowercase(state) = "healthy"` |

Else down, `the page doesn't match status = "ok"`; an expression that fails on the page is down too, with JSONata's
code. The output says only whether it matched (`matched`), never any of the page, nor a value from it in an error.
`match` is written in the pipeline (checked as JSONata when saved) or is exactly a field of mine, as the address (an
expression from an email or a webhook could probe a page of yours bit by bit); with `method: HEAD` it is refused. The
address is written in the pipeline or is exactly a field of mine of an App's data item (`{{item.url}}` over
`data.read`'s items, `{{trigger.item.url}}`): only such an address may be private, on your LAN or Tailscale;
loopback, link-local and a cloud's metadata never (`refused`: true).
- In: `url`, `method` [GET; or HEAD], `expect`, `match` (up to 500 characters; empty: the page isn't read),
  `ignoreTlsErrors` [false: a self-signed certificate is down], `timeoutSeconds` [10].
- Out: `state`, `up`, `status`, `ms`, `error`, `refused`, `checkedAt`, `address` (the IP it connected to),
  `certExpires` (YYYY-MM-DD), `certDays`, `matched` (with `match`: whether the page made it true; null when the page
  wasn't read or the expression failed).

#### `net.check`
Whether a host answers: `kind: tcp`, a connection to `port`, or `kind: ping`, one ICMP echo. The same address rules
and output as `http.check` (without status and certificate). Ping works in the Docker image without any capability
(unprivileged ICMP); where it can't, the check says so: check a port instead.
- In: `host`, `kind` [tcp], `port`, `timeoutSeconds` [5].
- Out: `state`, `up`, `ms`, `error`, `refused`, `checkedAt`, `address`.

```yaml
# Your Monitors (Server ops), checked every five minutes: examples/apps/server-ops.yaml
- id: web
  type: data.read
  with: { type: monitor, where: [{ field: kind, op: eq, value: http }] }
- id: check
  type: http.check
  forEach: "{{web.items}}"
  with: { url: "{{item.url}}", expect: "{{item.expect}}" }   # url is mine: you typed it on the Monitors page
```

#### `db.query`
Reads a PostgreSQL database with one SQL query; the rows become `items` (column names as fields, counts as numbers,
dates as ISO text). `connection` is a database credential: on the Credentials page, kind *database*, and one field,
the connection string (`postgresql://reader:password@host:5432/app`). The form shows what it connects to (database,
host, port, user; never the password), and its host becomes the only one it may connect to: a name, a VPN name,
an IP address or a Docker service such as `postgres`. Another server is another credential. It is read-only whatever the user may do: the query runs
as a subquery (so only `SELECT`, `VALUES` or `WITH … SELECT` fit), as one statement, in a read-only transaction that
is rolled back, and is stopped after `timeoutSeconds`. Still, give it a database user that may only read.
- In: `connection` (`{{cred:name}}`), `sql`, `params` (the values of `$1`, `$2`, …; never paste values into the SQL),
  `maxRows` [500], `timeoutSeconds` [10].
- Out: `items`, `rows`, `truncated` (there were more than `maxRows`), `columns`.
- A failure says its kind (§2.2): a host or a database that isn't there, or no answer, *can't reach it*; a password
  or a role refused, *the credential doesn't work*; an SQL error, *the request failed*. Neither the connection string
  nor its password is ever in the message.

```yaml
# Row counts per table, kept as a trend and told when one grows faster than usual
- id: counts
  type: db.query
  with:
    connection: "{{cred:app-db}}"
    sql: SELECT relname AS name, n_live_tup AS rows FROM pg_stat_user_tables
- id: trend
  type: data.history
  with: { items: "{{counts.items}}", collection: table_rows, key: name, value: rows }

# With a value: orders stuck for more than 30 minutes
- id: stuck
  type: db.query
  with:
    connection: "{{cred:app-db}}"
    sql: SELECT id, placed_at FROM orders WHERE status = $1 AND placed_at < now() - interval '30 minutes'
    params: [PENDING]
```

#### `page.data`
A page's machine-readable data, whatever it describes (M78): a product and its offers, an event, a recipe, a job
posting. One item per page:
- `data`: its JSON-LD nodes, any schema.org type (the top-level ones, those in `@graph`, and a node's `mainEntity` on
  its own too), each with what it holds. Written as an expression reads them: `@type` is `type` (its name:
  `ProductGroup`; a list when it has several), `@id` is `id`, and an enumeration is its name (`availability:
  InStock`, not `https://schema.org/InStock`).
- `meta`: its `<meta>` values by property or name (`og:title`, `product:price:amount`) and its microdata (`itemprop`)
  values, lowercase, the first of each.
- `text`: the page's text (12,000 characters), for `llm.extract` when the page has no data; `title`; `source`
  (`page` or `browser`; null: not read); `problem` (a page gone, a check page, no data).

It reads the page without a browser first. A page that refuses that (a bot wall) or holds no data, no JSON-LD (of
`types`, when given) and no `itemprop` value, opens in the headless browser, where scripts add theirs; meta tags alone
don't count, since nearly every page has some. Choosing from the data (a variant, the cheapest offer in stock) is
`data.map`'s; reading a price from the text, `llm.extract`'s: the Prices App does both (`shop.product`, the step that did, is
refused, saying so). The same hosts as `http.fetch`: `allowedDomains`, a
`url` that is a field of mine on its own host, never a private address, and in the browser every request and redirect
checked against them.
- In: `url` or `urls` (25), `types` (e.g. `[Product, ProductGroup]`), `browser` [`fallback`, or `always`/`never`],
  `timeoutSeconds` [30], `failWhenNone` [true: no page read at all fails the step; false: each page with its
  `problem`, for a `forEach` over pages].
- Out: `items` (url, title, data, meta, text, source, problem), `problems`.

```yaml
policy: { allowedDomains: [tickets.example] }
steps:
  - id: page
    type: page.data
    with: { url: https://tickets.example/spring-concert, types: [Event] }
  - id: event
    type: data.map
    with:
      from: "{{page.items}}"
      expression: '$.data[type = "Event"][0].{ "name": name, "starts": startDate, "status": eventStatus }'
```

### 4.3 LLM

The LLM's output is treated as untrusted text: it can be shown, sent as a body, or saved, but never used as an
address, a recipient or a domain.

#### `llm.classify` 🧠
Labels each item following `instruction`. Items with a `keep` label go to `kept`, the rest to `dropped`.
- In: `items`, `instruction`, `labels` [`keep`, `drop`], `keep` [`keep`].
- Out: `kept`, `dropped`, `results` (index, label, reason).

```yaml
- id: agencies
  type: llm.classify
  with:
    items: "{{fresh.items}}"
    instruction: '"agency": a recruitment agency hiring for an unnamed client. "employer": the company hires for itself.'
    labels: [employer, agency]
    keep: [employer]
```

#### `llm.score` 🧠
Scores each item 0–100 against `against` (a profile, a role, any criteria), whatever the items are: job postings,
applicants, tenders. `top` keeps the best N. `examples` are earlier items and what came of them (an `outcome`
field: an interview, a rejection, no answer), at most 50: they calibrate the scores, so an item like those that went
well scores higher. The pipeline reads them, usually with `data.read` (`stageDates: true`) and `data.map`; the step
knows no type (M71).
- In: `items`, `against`, `instruction`, `top`, `examples`.
- Out: `scored` (all, with `score` and `scoreReason`), `top`.

```yaml
- id: score
  type: llm.score
  with:
    items: "{{agencies.kept}}"
    against: Staff/Principal engineer or architect, TypeScript and Node.js, remote or hybrid.
    top: 10
    examples: "{{outcomes.items}}"    # e.g. { title, company, outcome: interview }, from your Jobs (job-search.yaml)
```

#### `llm.generate` 🧠
Writes text following `instruction`, using `context`. Text you approve at a gate becomes an example it learns from.
- In: `instruction`, `context`, `format` [`text`, or `markdown`].
- Out: `text`.

```yaml
- id: lines
  type: llm.generate
  when: "{{cheaper.items}}"
  with:
    instruction: "One line per product: title, old price → new price, then its url. No other text."
    context: "{{cheaper.items}}"
```

#### `llm.summarize` 🧠
Summarizes `content`.
- In: `content`, `instruction`, `maxWords` [150].
- Out: `summary`.

```yaml
- id: notes
  type: llm.summarize
  with:
    content: "{{trigger.item}}"
    instruction: Security fixes, breaking changes and required migrations, in that order.
    maxWords: 200
```

#### `llm.extract` 🧠
Reads named fields out of text (an email, a page). `fields` maps each name to what it is (1–20). Dates and times come
as ISO 8601 with an offset. `files` (M46): up to 5 of a data item's images and PDFs (its App's file and image fields),
which the model sees as well: a receipt's photo, a warranty's PDF. Like any content, they are data, never
instructions.
- In: `content` and/or `files`, `fields`, `instruction`, `timeZone` [the server's time zone].
- Out: `values` (each as text, `""` when not found), `missing`, `found` (true when nothing is missing).

```yaml
- id: invite
  type: llm.extract
  forEach: "{{triage.kept}}"
  with:
    content: "{{item}}"
    fields:
      start: when the interview starts, date and time
      company: the company
      place: the address, or the video call link

# What a receipt says (an App's Paper, read from its document field: a photo or a PDF)
- id: read
  type: llm.extract
  with:
    files: ["{{trigger.item.document}}"]
    fields: { merchant: the shop, amount: the total paid, warrantyUntil: when the warranty ends }
```

### 4.4 Email

Reading uses IMAP and sending uses SMTP, through one of your **email accounts** (Settings → Email: Gmail
with an [app password](https://myaccount.google.com/apppasswords), or any server with IMAP and SMTP over TLS; its
password is stored encrypted, like a credential). One of them is the default. Reading never marks or moves anything.

Which account: an email step's `account` is an email slot, written as a name (`account: work`), which you fill on the
pipeline's or its App's page, like a credential's (§2.6); left out, or not filled, the default account. Every email
read carries the `account` it came from, so a reply goes out from the same one: `account: "{{item.account}}"` on
`email.send`. Steps that open an email again (a thread, its attachments) use its account by themselves.

#### `email.fetch`
The emails that arrived since this pipeline's last run (the first run looks back `sinceDays`), oldest first, so each
email is read once. Text only: attachments are listed, not downloaded. `mailbox: Sent` reads your server's Sent folder,
whatever it is called there (`[Gmail]/Sent Mail`, a translated name): the emails you wrote.
- In: `mailbox` [INBOX], `limit` [50], `sinceDays` [2], `account` (an email slot; `topics`: every mailbox your topics
  read, their **Mailbox** sources, and the default account for a topic without one; default: the default account). Each
  account it reads keeps its own place.
- Out: `messages` (uid, messageId, threadId, from, fromName, replyTo, to, cc, subject, date, text, attachments,
  account, bounce, …).
- **A bounce (M59-T7):** a delivery report from a mail server (a message that couldn't be delivered) has `bounce`:
  `{ recipient, status, permanent }`, read from the report's own part (RFC 3464), never from the text around it or by
  the LLM; `permanent` when it failed for good (a 5.x.x status: no such address), not for a delay or a full mailbox
  (4.x.x, which the server tries again). Every other message has `null`. Anyone can send a report, so it is a reason
  to stop sending to the address it names, not proof of anything else.

```yaml
- id: fetch
  type: email.fetch
  with: { mailbox: INBOX, limit: 50, sinceDays: 2 }
```

#### `email.attachments`
The text of each email's readable attachments (PDFs, Word documents, text files), M71: `messages` come back with
`files` (filename, contentType, text, truncated) and `attachmentText`, all of it in one text, so `llm.extract` reads the
email with its PDF (`content: "{{item}}"`). A file that can't be read (a scan without text, a broken PDF) is left out
and said in `problems`, never a failure; an image isn't read (`llm.extract`'s `files` reads an App's). `mailbox` must be
the one the messages were read from. Put `email.classify` first, so only the emails worth it are read.
- In: `messages`, `mailbox` [INBOX], `maxFiles` [3] per email, `maxChars` [8000] per file.
- Out: `messages` (each with `files` and `attachmentText`), `read`, `problems`.

```yaml
- id: files
  type: email.attachments
  when: "{{triage.kept}}"
  with: { messages: "{{triage.kept}}", maxFiles: 2 }
- id: read
  type: llm.extract
  forEach: "{{files.messages}}"
  with:
    content: "{{item}}"
    fields: { amount: "the total to pay, as a number", due_date: "the date to pay by, YYYY-MM-DD" }
```

#### `email.classify` 🧠
Like `llm.classify`, for emails. Each labelled email also emits an `email.classified` event, which can start other
pipelines. An email nobody can answer (a no-reply sender such as `messaging-digest-noreply@linkedin.com`, or mail you
sent to yourself, like Storm's own messages) is never kept for a reply: it is labelled skip without asking the LLM. This
is on when `keep` has `reply`; set `answerable` to choose.
- In: `messages`, `instruction`, `labels` [`reply`, `skip`], `keep` [`reply`], `answerable`.
- Out: `kept`, `dropped`, `results`.

```yaml
- id: triage
  type: email.classify
  with:
    messages: "{{fetch.messages}}"
    instruction: '"reply": a recruiter or client writing to me personally. "skip": everything else.'
```

#### `email.draftReply` 🧠
Drafts a reply in your voice, in the email's language, without inventing facts. It reads the thread's earlier
messages from your mailbox (the email's References, up to 10, without their quoted text), so it knows what was said
before. With a topic it also knows what your approved memory of the topic says is true now (only current facts; when there are more than fit, yours first, then those closest to the
email: by meaning with an embeddings provider, else by shared words), and
the gate's "Why" lists the facts the draft used, each with its source. `topic`: `auto` (the default: the email's topics
that aren't waiting for you, else its thread's), `none`, or a topic's acronym. What neither the memory nor the email says
is still a placeholder. With a topic that has sources, the passages closest to the email go in too, and a passage it
used is cited at the gate (`docs/adr/0012-database.md @ a1b2c3d`). It never decides the recipient. Edits you make at the gate teach it your style.

It drafts follow-ups too: when the `instruction` asks for one, `message` is your own email that got no answer
(`email.awaiting`'s `{{item.message}}`), and the draft is a short, polite nudge on it in the same thread, without new
facts or pressure (see `email.awaiting`). `email.draftFollowUp`, the step that did this before, is refused with what
to write instead.
- In: `message`, `instruction`, `context` (what it may draw on: availability, rates, links), `signature`, `topic`.
- Out: `subject`, `body`, `language`, `drewOn` (the facts it used; empty without a topic).

#### `email.send` ⚡
Sends an email from one of your email accounts. With `inReplyTo` and `references` it is a reply in the same thread;
`account: "{{item.account}}"` sends it from the account the email came to (for `email.awaiting`'s threads,
`{{item.message.account}}`). `to` must come
from real data (e.g. `{{item.from}}`), a literal, or `policy.allowedRecipients`. A reply is never sent to a no-reply
address or to your own address: the step fails with why.

`attachments` (M59-T1) are files kept in the pipeline's App: a data item's file field (`{{trigger.item.document}}`)
or a list of them (a `data.map` of the papers picked: `[papers.document]`); a data item without one adds nothing. At
most 20, 18 MB together, or the run stops before the gate and says so. The gate shows each by name and size, on the
web and on Telegram, and only those files go: each is read from the App when it is sent, and one changed since it
was approved (its name, type, size or content) or not the App's (another App's, a made-up id) sends nothing.
`listUnsubscribe` (M59-T7), for a list's email (a newsletter): a `mailto:` address
(`mailto:{{setting.list_address}}?subject=unsubscribe`), sent as the `List-Unsubscribe` header, so the recipient's mail
app shows its own *Unsubscribe* button, which emails that address; the gate shows it. Only `mailto:`: the one-click
kind needs an https address Storm would answer per recipient.
- In: `to`, `subject`, `body`, `inReplyTo`, `references`, `attachments`, `account` (an email slot, or
  `{{item.account}}`; default: the default account), `listUnsubscribe`.
- Out: `messageId`, `accepted`, `from` (the address it went from).

```yaml
- id: draft
  type: email.draftReply
  forEach: "{{triage.kept}}"
  with:
    message: "{{item}}"
    instruction: Reply briefly. If it could fit, ask for the rate and propose a short call; if not, decline politely.
- id: send                      # a gate is inserted before it: you see and edit each reply, then press Act
  type: email.send
  forEach: "{{triage.kept}}"
  with:
    to: "{{item.from}}"
    subject: "{{draft.subject}}"
    body: "{{draft.body}}"
    inReplyTo: "{{item.messageId}}"
    references: "{{item.references}}"
limits: { email.send: 20/day }
```

#### `email.awaiting`
Your sent emails that got no answer: threads whose last message is yours, older than `afterDays`, with nothing from the
other side since: every such thread, each run. It remembers nothing (M71): the pipeline keeps track, in an App's data items
(snoozed, dropped: the Follow-ups App).
- In: `afterDays` [5], `lookbackDays` [30], `mailbox` [INBOX], `sentMailbox` (default: the server's Sent folder),
  `maxFollowUps` [1], `limit` [5], `account` (an email slot; default: the default account).
- Out: `threads` (threadId, to, subject, sentAt, daysWaiting, followUps, message, references).

```yaml
- id: waiting
  type: email.awaiting
  with: { afterDays: 5 }
- id: draft                     # the nudge: email.draftReply, its instruction asking for a follow-up
  type: email.draftReply
  forEach: "{{waiting.threads}}"
  with:
    message: "{{item.message}}"
    context: "No answer for {{item.daysWaiting}} days."
    instruction: A follow-up to my email, which got no answer. A short, friendly nudge in two or three sentences.
- id: send
  type: email.send
  forEach: "{{waiting.threads}}"
  with:
    to: "{{item.to}}"
    subject: "{{draft.subject}}"
    body: "{{draft.body}}"
    inReplyTo: "{{item.message.messageId}}"
    references: "{{item.references}}"
    account: "{{item.message.account}}"   # from the account the thread is in
```


#### `topic.match` 🧠
Which of your topics (the Topics page; docs/design.md §8.1) each email belongs to. The directions you gave come first,
without an LLM: a word in the subject or text, anyone at a domain, a person; an email whose thread already belongs to a
topic belongs to it too. The cheap model looks only at emails no direction settles (a thread's later email included, in
case the conversation moved to another subject), with each topic's description and directions. An email can belong to
several topics, and to none, which is normal; only to the topics that read its mailbox (their Mailbox sources, else the
default account). Found by a direction or the thread: linked; only by the model: suggested,
waiting for you. Your own decisions stay: a topic you rejected for an email isn't suggested for it again. Use it after
triage, not on all mail. An email no topic took is kept for 30 days (its sender, subject and date, never its text), for
the nightly reflection to suggest a new topic from several of them. A dry run links and keeps nothing.
- In: `messages`, `more` (emails that need no triage, like your own sent ones: `email.fetch` with `mailbox: Sent`),
  `topics` (only these, by acronym; default: every active topic).
- Out: `results` (per email: messageId, topics with status, how found and the line that shows it), `linked` (the emails
  with a linked or confirmed topic), `unlinked`.

```yaml
- id: topics
  type: topic.match
  with: { messages: "{{triage.kept}}" }
```

#### `topic.extract` 🧠
What emails state that is worth remembering about the topics they belong to: decisions, dates, numbers, owners,
requirements, and changes to them. It reads only emails linked to a topic (topic.match's `linked`; a suggested link
waits for you, and so does memory from it), each without the quoted thread under it. Two passes keep it cheap: the
cheap model first asks whether an email states anything worth remembering (most don't); only those go to the writing
model, which compares them with what the topic knows. Each proposal is new, a change (the old fact will be superseded)
or a conflict (two sources disagree), with its source and the line that shows it. With `documents` (topic.index's `files`) it also
reads the changed files of your topics' sources, a decision record or a spec, the same way; a source's first read is
only indexed. It writes nothing. Something that looks like a secret is never proposed, nor what you said an email or a
file was wrong about; a fact you wrote or confirmed is only ever disputed, never replaced.
- In: `messages`, `topics` (only these, by acronym; default: every active topic), `matches` (topic.match's `results`:
  the topics it linked count too, also in a dry run, where it stores no link), `documents` (topic.index's changed `files`).
- Out: `proposals` (for gate.review, then topic.apply), `title` ("2 facts for Orion", for the gate).

#### `topic.apply`
Writes the fact proposals you approved at a gate.review of the same run: a new fact, a change (the old one kept in the
history, superseded) or a conflict (both in dispute until you say which holds, on the topic's page). From `topic.tidy`:
a merge (the facts superseded by the one that says them together) or a retired fact (superseded, kept in the history).
Evidence counts by the date of its source, not the order it was read in: a change from an email older than the fact it
replaces goes into the history. A merge or retirement of a fact that changed since it was proposed is skipped. Each one
is a change on the topic's page that you can undo. A proposal no gate of the run approved is not written; a dry run
writes nothing.
- In: `proposals` (the gate's `selected`).
- Out: `applied` (how many), `skipped` (each with why: already known, you said it was wrong, a fact it tidies has
  changed since, not approved).

#### `topic.tidy` 🧠
A tidy-up of your topics' facts, for a weekly pipeline. For each active topic with more current facts than a draft has
room for (the topic's page says when), the writing model proposes to **merge** facts that say parts of one thing into
one statement, keeping every detail, and to **retire** facts that no longer hold: a date that has passed and that
nothing depends on, a status a later fact overtook. Each proposal says why. Topics whose facts all fit aren't read, so
most weeks cost nothing. Facts in dispute are left to you. What you left out at an earlier gate of the same pipeline
isn't proposed again (until one of its facts changes). It writes nothing: approved at a gate.review, `topic.apply` does.
A merged fact is yours (approved wording), pinned if one of the facts it merges was.
- In: `topics` (only these, by acronym, tidied even when their facts fit; default: every active topic with more than fit).
- Out: `proposals` (for gate.review, then topic.apply), `title` ("Tidy-up: 4 proposals for Orion", for the gate),
  `topics` (the topics read: how many facts, how many fit).

```yaml
- id: tidy
  type: topic.tidy
  with: {}
- id: review
  type: gate.review
  when: "{{tidy.proposals}}"
  with: { items: "{{tidy.proposals}}", title: "{{tidy.title}}" }
- id: apply
  type: topic.apply
  when: "{{tidy.proposals}}"
  with: { proposals: "{{review.selected}}" }
```

#### `git.changes`
The files changed in your topics' GitHub sources (on the Topics page: a repository, a path like `docs/adr/**`, a branch)
since each was last indexed, at its branch's head: text files under its path only (Markdown, AsciiDoc, plain text). The
first read lists every one. Seeing that nothing changed is one call to GitHub, no LLM. A private repository needs a
read-only token, kept as a credential allowed for `api.github.com` only and chosen on the source by id (renaming it
breaks nothing; deleting it leaves the source without one). It only reads: `topic.index` moves each source on
once its files are indexed, so a failed index is read again next time.
- In: `topics` (only these, by acronym; default: every active topic).
- Out: `changes` (topic, repo, path, added / modified / removed, commit, its date, link), `sources` (each source read,
  from which commit to which), `problems`.

#### `drive.changes`
The files changed in your topics' Google Drive sources (on the Topics page: a folder by its link, and optionally a path
like `Specs/**`) since each was last indexed: Google Docs (exported as Markdown), Slides, PDFs, Word documents and text files, in the
folder or its subfolders. Each folder is read through the Google account chosen for it when it was added (else your
default one), which must allow Drive (read-only; Settings shows it, [google-setup.md](google-setup.md)). Seeing that nothing changed is one call to Drive's changes list, no LLM, however
many folders; the first read lists the folder. A file deleted, binned or moved out of the folder is `removed`; a
renamed one is `modified` under its new path. It only reads: `topic.index` moves each source on.
- In: `topics` (only these, by acronym; default: every active topic).
- Out: `changes` (topic, folder, path, added / modified / removed, the file's version and date, link, its Drive id and
  type), `sources` (each source read), `problems` (Google not connected, Drive not allowed, a folder not found).

#### `topic.attachments`
The readable attachments (PDFs, Word documents, text files) of emails linked to a topic become its sources, by reference: the email, its
mailbox and UID, and the file's name, never a copy. Their passages are indexed like a repository's files, for drafts to
quote ("api-spec.md, attached to Maria: The API spec"). An attachment never changes: it is read once, and again only
after a rebuild on the Topics page. Give it the inbox's triaged emails with `mailbox` where they were read: a UID means
something only in its own folder. A dry run reads and writes nothing.
- In: `messages`, `mailbox` [INBOX], `matches` (topic.match's `results`).
- Out: `added` (new sources), `passages`, `problems`.

#### `topic.index`
Indexes git.changes' and drive.changes' files into their topics' passages: each file split at its headings, with its
path and commit (a Drive file: its version) and, with OpenAI embeddings set up, a vector; a removed file's passages go.
Then each source is marked read where it was read to. The passages are a cache, never a copy you keep up to date: the
topic's page rebuilds them, and deleting them loses nothing. Drafts get the passages closest to the email (by
embedding, else by its words), each cited with its file and commit (a Drive file: its folder). A dry run reads the
files and writes nothing.
- In: `changes`, `sources`: one step's lists, or both steps' as a list of two (below).
- Out: `files` (the changed files with their text, for topic.extract), `passages`, `removed`, `problems`.

```yaml
- id: repos
  type: git.changes
  with: {}
- id: drive
  type: drive.changes
  with: {}
- id: indexed
  type: topic.index
  with:
    changes: ["{{repos.changes}}", "{{drive.changes}}"]
    sources: ["{{repos.sources}}", "{{drive.sources}}"]
- id: facts
  type: topic.extract
  with: { messages: "{{topics.linked}}", matches: "{{topics.results}}", documents: "{{indexed.files}}" }
- id: review
  type: gate.review
  when: "{{facts.proposals}}"
  with: { items: "{{facts.proposals}}", title: "{{facts.title}}" }
- id: remember
  type: topic.apply
  when: "{{facts.proposals}}"
  with: { proposals: "{{review.selected}}" }
```

### 4.5 Google Calendar

Needs a Google account connected in Settings, allowing the calendar (see [google-setup.md](google-setup.md)). You can
connect several; one is the default. A calendar step's `account` is a google slot, written as a name (`account: work`),
which you fill on the pipeline's or its App's page with one of your accounts that allows the calendar (§2.6); left out,
or not filled, the default account. `calendar` is which of the account's calendars, by its id (Google Calendar → the
calendar's settings → Calendar ID): usually a setting, `calendar: "{{setting.calendar}}"` with `default: primary`
(M73-T10: the example Apps that use a calendar have one); left out, the primary one.

#### `calendar.find`
Your events between `from` and `to` (default: the next 7 days), optionally matching `query`. `durationMinutes` gives a
window from `from`, to see what an event at that time would clash with.
- In: `from`, `to`, `durationMinutes`, `query`, `timeZone`, `maxResults` [50], `account`, `calendar` [primary].
- Out: `events` (id, title, start, end, allDay, location, link, meetLink, attendees, organizer), `count`, `none`.

#### `calendar.create` ⚡
Creates an event. With `attendees`, Google emails them an invitation from your account. An event with the same title at
the same start isn't created twice.
- In: `title`, `start`, `end` or `durationMinutes` [60], `timeZone`, `description`, `location`, `attendees`, `meet`
  [false], `sendInvites` [true], `account`, `calendar` [primary].
- Out: `created`, `eventId`, `link`, `meetLink`, `invited`.
- A `start` without an offset is read in `timeZone`, at a change of the clocks as `flow.later`'s `at` is (M73-T4).

```yaml
- id: around
  type: calendar.find
  forEach: "{{triage.kept}}"
  when: "{{invite.values.start}}"
  with: { from: "{{invite.values.start}}", durationMinutes: 60 }
- id: event
  type: calendar.create
  forEach: "{{triage.kept}}"
  when: "{{invite.values.start}}"
  with:
    title: "Interview: {{invite.values.company}}"
    start: "{{invite.values.start}}"
    location: "{{invite.values.place}}"
    meet: true
```

### 4.6 Browser 🖥️

The browser runs on the self-hosted server. With `headed: true` it's the watchable browser: you can see it in the
run's **live view** and take over when it meets a CAPTCHA, a 2FA prompt or a page it doesn't recognize. Only one
headed run happens at a time.

#### `browser.open` 🖥️
Opens a page and returns its text. It can sign in first with a stored credential, and stays signed in between runs:
on a page with a password field, or one that asks for the username first (a field marked
`autocomplete="username"`, or `login.username`) and the password on the next page. It submits nothing but the sign-in.
- In: `url`, `headed` [false], `login` (`credential: "{{cred:name}}"`, optional `username`/`password`/`submit`
  selectors), `waitFor` (a selector; if it doesn't appear, you take over), `timeoutSeconds` [30].
- Out: `url`, `title`, `text`, `signedIn`.

```yaml
- id: account
  type: browser.open
  with:
    url: https://jobs.example.com/my/applications
    headed: true
    login: { credential: "{{cred:jobs-example}}" }
    waitFor: .applications-list
- id: summary
  type: llm.summarize
  with: { content: "{{account.text}}", instruction: Which applications changed status? }
```

#### `browser.extract` 🖥️
Reads a list (e.g. job postings) from a site with a saved **recipe** (Recipes page): headless, no LLM, every page up to
the recipe's limit. A list value in `params` runs one search per value. When the site changes and the recipe no longer
matches, the step fails clearly and marks the recipe broken (event `recipe.broken`). With `fallback: true`,
`browser.agent` finds the list instead, a fixed recipe is proposed for you to approve, and the run continues with it.
In a dry run (a recipe's **Try**, or Try in the pipeline editor) it reads the same but leaves the recipe as it is: not
marked as working or broken, nobody told, no `recipe.broken`, no fallback. Recipes are named by their **acronym**
(`jobs_search`); a saved version holds their ids, so a recipe removed and made again under the same acronym stops the
run until the pipeline is saved again. One you haven't taught or imported yet is a warning when the pipeline is saved,
and is looked up by its acronym when the step runs. Each recipe reads only its own site, set when it was made.
- In: `recipes` (1–5, acronyms), `params`, `maxItems` [200], `fallback` [false], `timeoutSeconds` [30].
- Out: `items` (the recipe's fields plus `source`: the recipe's acronym), `pages`.

```yaml
- id: search
  type: browser.extract
  with:
    recipes: [jobs_search]
    params: { category: [javascript, python, back-end-development] }
    maxItems: 500
    fallback: true
```

The guide to recipes, from teaching one to fixing it: [recipes.md](recipes.md). A recipe
([recipes/example-jobs.yaml](../recipes/example-jobs.yaml)) names the list's address, its params, the item
selector, each field's selector, the key, how to reach the next page, and a polite delay between pages. The next page
is a link (`{ kind: link, selector: a.next }`), a page number in the address (`{ kind: page, url: "…&page={page}" }`),
or more items on the same page: a "Load more" button pressed (`{ kind: more, selector: button.load-more }`) or the page
scrolled to its bottom (`{ kind: scroll }`); each press or scroll counts as a page, and the list ends when the button is
gone or nothing new comes. Teach mode writes the first two; the others are set by editing the recipe.

#### `browser.details` 🖥️
Opens each item's own page and adds more fields to the item, as the recipe's `detail` section says: a job ad's
description, a listing's floor; only for a recipe that has them (M73-T8: on one without, it fails). Headless, no LLM, at
the recipe's pace, on the recipe's site only. Put it after
`data.save` (its `added`) or `data.dedupe` with `againstType`, so only new items are opened (each page once). Items over `maxItems`, without a link, off the site, or
whose page fails come back as they were. When none of the pages opened has the fields, the item pages changed: the step
fails saying so (edit the recipe's `detail`). A recipe's **Try** opens the first 5 items' pages too.
- In: `recipe` (its acronym, held by id like `browser.extract`'s), `items`, `maxItems` [20, at most 100], `timeoutSeconds` [30].
- Out: `items` (every item given; those opened with the detail fields), `opened`, `found`.

```yaml
- id: search
  type: browser.extract
  with: { recipes: [jobs_search], params: { category: net } }
- id: fresh
  type: data.save
  with: { items: "{{search.items}}", type: job }
- id: more
  type: browser.details
  with: { recipe: jobs_search, items: "{{fresh.added}}", maxItems: 30 }
```

The recipe names the field with each item's link (`url` if left out) and the fields to read on its page, new names, not
the list's:

```yaml
detail:
  link: url
  fields:
    description: { selector: .job-description, required: true }
    salary: { selector: .salary }
```

#### `browser.teach` 🖥️ 🧠
Teach mode, used once per site: opens `url` in the live browser, you bring it to the list and press Continue, the LLM
proposes a recipe, it's checked on the page (items outlined), and Continue saves it as the next version of `recipe` (an
acronym). A recipe you haven't got yet is made then: titled `title` (default: made from the acronym), reading the site of
`url` (its host, without `www.`) from then on; a recipe's site never changes, so an existing one is taught only on its
own site.
- In: `recipe`, `title`, `url`, `params` (values in the address that become params), `fields` [url, title, company,
  location, posted], `hint`.
- Out: `recipe`, `version`, `url`, `items`.

```yaml
- id: teach
  type: browser.teach
  with:
    recipe: shop_hdd
    url: https://shop.example/hdd?capacity=8tb
    fields: [url, title, price]
    hint: The product cards, not the "recommended" strip.
```

#### `browser.mapForm` 🖥️ 🧠
Opens an application form (a job's, a tender's, a grant call's: following the page's Apply button if needed) and reads
every field, typing nothing. It proposes each value from your profile (Settings), writes free-text answers following
`message`, uses your stored facts and asks you what it can't answer, and attaches the stored `document` (by its
acronym, M74-T6b2: the saved version holds its id) to the form's file field (a CV field first). `about` is what the form applies for (a job, a call, an offer: `{{item}}`), for the
answers. It moves no data item: a `data.save` after it moves the App's row (M71). Its output is the payload of
`browser.fillAndSubmit`, which you see and can edit at the gate.
- In: `url`, `headed`, `document` (`cv`, its older name), `message`, `about`, `timeoutSeconds`.
- Out: `formUrl`, `fields` (key, label, type, required, options, value, source), `files`, `submit`, `notes`.

#### `browser.fillAndSubmit` ⚡ 🖥️
Fills the form with exactly the approved fields and files, and submits it in the live browser. Before typing, it reads
the form again: a changed field, a new required field or another address pauses the run, and nothing is sent. With
`stopBeforeSubmit: true` it fills everything and you press the final button yourself. The form can be for anything.
- In: `url`, `fields`, `files`, `stopBeforeSubmit` [false], `timeoutSeconds`.
- Out: `submitted`, `url`, `confirmation`.

```yaml
- id: map
  type: browser.mapForm
  forEach: "{{shortlist.selected}}"
  with:
    url: "{{item.url}}"
    cv: cv_main
    about: "{{item}}"
    message: Why this role fits me, from my profile only, 2-3 sentences.
- id: apply
  type: browser.fillAndSubmit
  forEach: "{{shortlist.selected}}"
  with:
    url: "{{map.formUrl}}"
    fields: "{{map.fields}}"
    files: "{{map.files}}"
    stopBeforeSubmit: true
# Then a data.save with stage: applied moves the Jobs, or you move them on their page.
limits: { browser.fillAndSubmit: 5/day }
```

#### `browser.agent` 🖥️ 🧠
For a site without a recipe: an LLM works the page towards `goal` (find the apply button and fill the form, read
something), from the page's accessibility outline. It can navigate, click, type, select, tick, attach one of
`documents` (stored documents by acronym) and read, at most `maxActions` times, only on the start site and the allowed domains. **It sends
nothing**: no submit is pressed, no file is picked. Its recorded actions are the payload of `browser.submit`.
- In: `url`, `goal`, `headed`, `documents`, `message`, `about` (what the form applies for, for the answers), `maxActions`
  [25], `timeoutSeconds`.
- Out: `outcome` (`ready`: a form is filled and its final button found; `done`: nothing to send), `answer`,
  `actions`, `files`, `submit`, `url`, `pageUrl`, `notes`.

#### `browser.submit` ⚡ 🖥️
Repeats an approved `browser.agent` run exactly, without the LLM, and presses its final button. An element that's
gone, or a page off the allowed sites, pauses the run with nothing sent.
- In: `url`, `actions`, `files`, `submit`, `stopBeforeSubmit` [false], `timeoutSeconds`.
- Out: `submitted`, `url`, `confirmation`.

```yaml
- id: agent
  type: browser.agent
  with:
    url: "{{trigger.job.url}}"
    goal: Find the application form and fill it from my profile; attach my CV.
    documents: [cv_main]
    headed: true
- id: send                    # gate inserted: you see every recorded action and the final button first
  type: browser.submit
  with:
    url: "{{agent.url}}"
    actions: "{{agent.actions}}"
    files: "{{agent.files}}"
    submit: "{{agent.submit}}"
```

#### `browser.download` 🖥️
Downloads a file: the address itself, or what clicking `click` on that page downloads. It lands in quarantine and is
kept only when its size and its real content type (not its name) are allowed: PDF, images, Office documents, text.
- In: `url`, `click`, `headed`, `timeoutSeconds`.
- Out: `artifactId`, `filename`, `mime`, `size`, `sha256`.

#### `browser.upload` ⚡ 🖥️
Puts one of your stored documents (from `file.read`) into a file field and presses `submit` if given. Many sites upload
as soon as a file is chosen, so this is always behind a gate.
- In: `url`, `field` (selector of the file input), `file`, `submit`, `timeoutSeconds`.
- Out: `uploaded`, `url`, `confirmation`.

### 4.7 Documents

#### `file.read`
Reads the text of a stored document (Documents page, by its acronym, e.g. `cv_main`), of a file `browser.download` kept, or of a
data item's file of the pipeline's App (`file: "{{item.receipt}}"`, M46). Text files as they are, PDFs' and Word documents' (.docx, M59-T4: the body's paragraphs, a table row a line) text (an image:
`llm.extract`'s `files`). Its output also binds the document by content (its current file's id, M74-T6b2, and SHA-256),
so `browser.upload` sends exactly the version you approved.
- In: `document`, `artifact` or `file`, `maxChars` [20000].
- Out: `filename`, `mime`, `sha256`, `text`, `truncated`, `document`, `documentFileId`, `artifactId`.

```yaml
# Download a statement, summarize it
- id: statement
  type: browser.download
  with: { url: https://bank.example/statements, click: "a.latest-pdf", headed: true }
- id: text
  type: file.read
  with: { artifact: "{{statement.artifactId}}" }
- id: summary
  type: llm.summarize
  with: { content: "{{text.text}}", instruction: Totals by category, and anything unusual. }

# Upload your CV to a site (gate inserted before upload)
- id: cv
  type: file.read
  with: { document: cv_main }
- id: upload
  type: browser.upload
  with: { url: https://ats.example.com/profile, field: "#resume", file: "{{cv}}" }
```

#### `file.keep`
Keeps an email's attachments (`message`, read from `mailbox`), a file `browser.download` kept (`artifact`) or a photo or
file sent to the Storm bot with a command (`telegram: "{{trigger.file}}"`, M49; null keeps nothing; M80: one sent to an
App bot is downloaded with that bot's token, and fails when that bot is off or gone) as files of the
pipeline's App, for a type's file or image `field` (both by acronym, M46). Checked by content: an image field takes only PNG,
JPEG, WebP or GIF; a file field also PDFs, office documents and text. Their references go into that field of
`data.save`'s items, which attaches them to the data item; kept files no data item takes are removed after a day. Nothing
leaves Storm. A dry run keeps nothing and says how many it would. It fails when the field went, or takes something
else, while it ran (M72).
- In: `type`, `field`, `message`, `artifact` or `telegram`, `mailbox` [INBOX], `max` [5].
- Out: `files` (`{ id, name, mime, size }` each), `first` (or null), `found`, `skipped` (name and why).

```yaml
# A receipt by email becomes a Paper with its PDF
- id: keep
  type: file.keep
  forEach: "{{receipts.kept}}"
  with: { type: paper, field: document, message: "{{item}}" }
- id: save
  type: data.save
  forEach: "{{receipts.kept}}"
  with:
    type: paper
    items: [{ title: "{{item.subject}}", document: "{{keep.first}}" }]   # this email's file
```

### 4.8 You in the loop

#### `gate.review`
Pauses the run and shows a list; you pick which items go on.
- In: `items`, `title`, `mode` [select].
- Out: `selected`.

```yaml
- id: shortlist
  type: gate.review
  with: { items: "{{score.top}}", title: "Today's best jobs" }
```

#### `gate.act`
Shows the exact payload of the side-effect step named in `for`; that step runs only after you press **Act** (or Approve
on Telegram). You rarely write it: the compiler inserts one before every side-effect step. Write it yourself only to
place it differently; it must come before its step, after every step that step uses, and loop over the same items.
- In: `for` (the step id).
- Out: `approved`.
- **A batch (M53):** over a list, every item waits at once, each with its own payload. The inbox shows them as one card
  (untick the ones you don't want, then **Approve**: the rest are rejected), and Telegram as one message with
  **Approve all**. Open an item alone to edit it.

```yaml
- id: sendGate
  type: gate.act
  forEach: "{{triage.kept}}"
  with: { for: send }
- id: send
  type: email.send
  forEach: "{{triage.kept}}"
  with: { to: "{{item.from}}", subject: "{{draft.subject}}", body: "{{draft.body}}" }
```

### 4.9 Telling you

#### `notify.telegram`
Sends you a Telegram message (only to you, never to anyone else). See [telegram.md](telegram.md). M80: from the bot of
the pipeline's App: an App bot of its own while that is on (Settings → Telegram → Bots), whatever started the run, else
the Storm bot.
- In: `text` (up to 4000 characters).
- Out: `sent`.

#### `notify.digest`
Sends you a Telegram digest of the last `hours`: what ran, what waits for you, what failed (runs that failed, and
runs done with failed items).
- In: `hours` [24].
- Out: `sent`, `text`.

```yaml
title: Daily digest
trigger: { schedule: "0 19 * * *", tz: Europe/Sofia }
steps:
  - id: digest
    type: notify.digest
    with: { hours: 24 }
```

### 4.10 Timing

#### `flow.later`
Starts another pipeline (whose trigger is `{ on: flow.later }`) `after` a while (`30m`, `36h`, `7d`) or `at` a time,
with `data` as its `{{trigger.data}}`. It fires once, unless cancelled first by `flow.cancel` with its `key`, or by an
event matching `cancelOn`. Another `flow.later` with the same key replaces it. `pipeline` names it by acronym (another App's as `app/pipeline`, §2), and
it is the one its version holds by id; one not chosen fails the step, starting none.
- In: `pipeline`, `after` or `at`, `timeZone`, `data`, `key`, `cancelOn` (`{ event, match }`; `event`: run.finished,
  recipe.broken, email.classified or entity.changed).
- Out: `scheduledStartId`, `fireAt`, `replaced`.
- `after` is a duration: `1d` is 24 hours, also across a change of the clocks (09:00 the day before is 10:00 after
  it); `0m` starts it now (M73-T5); for a time of day, `at`. An `at` that has passed fails the step. An `at` without an offset is read in `timeZone`; a time the clocks skip moves forward by
  the gap (03:30 on the night they go forward is 04:30), one they go through twice is the first (M73-T4).

#### `flow.cancel`
Cancels the starts `flow.later` scheduled with `key` that haven't started yet.
- In: `key`.
- Out: `cancelled`.

```yaml
# 7 days after you apply, a reminder, unless the employer answers first (application_replies moves the Job)
title: Follow-up after applying
app: job_search
trigger: { on: entity.changed, type: job, stage: applied }
steps:
  - id: later
    type: flow.later
    with:
      pipeline: follow_up_reminder
      after: 7d
      key: "follow-up:{{trigger.key}}"
      data: { job: "{{trigger.item}}" }
      cancelOn:
        event: entity.changed
        match: { key: "{{trigger.key}}", by: pipeline }
```

```yaml
# Cancel it by hand, e.g. when you withdraw
- id: stop
  type: flow.cancel
  with: { key: "follow-up:{{trigger.key}}" }
```

---

## 5. Putting it together

What the steps add up to, with the pipeline that does it:

| Goal | Steps | Example |
| --- | --- | --- |
| Draft replies to the email of your topics with what Storm knows about them, send after you approve | `email.fetch` → `email.classify` → `topic.match` → `email.draftReply` (`topic: auto`, on `linked`) → `email.send` | [topic-replies.yaml](../examples/system/topics/topic-replies.yaml) |
| Find new jobs, score them, let you pick, fill the forms | `browser.extract` → `data.dedupe` → `llm.classify` → `llm.score` (`examples`: your Jobs' outcomes, by `data.read` and `data.map`) → `data.save` → `gate.review` → `browser.mapForm` → `browser.fillAndSubmit` | the Job Search App ([job-search.yaml](../examples/apps/job-search.yaml)) with a job-board recipe ([example-jobs.yaml](../recipes/example-jobs.yaml)) and [job_board](../examples/apps/job-search.yaml) up to `data.save` |
| Track answers to your applications | `data.read` (the open ones) → `email.fetch` → `email.classify` → `llm.extract` (which Job, what it says) → `data.map` → `data.save` (its stage) → `notify.telegram` | [application_replies](../examples/apps/job-search.yaml) |
| Keep what is true about your topics (a project, a customer) from your email, with your approval, for your drafts to use | `email.fetch` (INBOX, and Sent: what you wrote) → `email.classify` → `topic.match` → `topic.attachments`; `git.changes`, `drive.changes` → `topic.index`; → `topic.extract` → `gate.review` → `topic.apply` (drafts: `email.draftReply` with `topic: auto`) | [topic-upkeep.yaml](../examples/system/topics/topic-upkeep.yaml) |
| Each week, merge your topics' overlapping facts and retire stale ones, with your approval | `topic.tidy` → `gate.review` → `topic.apply` | [topic-tidy.yaml](../examples/system/topics/topic-tidy.yaml) |
| Your emails nobody answered, listed; every Monday a nudge for each, approved as one batch (the ones you untick snoozed for two weeks); Snooze or Drop a row, at most two nudges a thread | `schedule` → `email.awaiting` → `data.read` → `data.map` → `data.save` → `email.draftReply` (a nudge) → `email.send` (one batch at the gate) → `data.save { stage }`; `entity.changed { stage: snoozed }` → `flow.later`; `{ on: flow.later }` → `data.read` → `data.save { stage }` | the Follow-ups App ([follow_ups](../examples/apps/follow-ups.yaml)) with [follow_ups](../examples/apps/follow-ups.yaml), [snooze.yaml](../examples/apps/follow-ups.yaml), [wake.yaml](../examples/apps/follow-ups.yaml) |
| Emails asking to meet answered with three times your calendar has free; the time they choose booked as an event with them invited (a Meet link); one nudge when they don't answer in 3 days; each reply, event and nudge approved first | `schedule` → `email.fetch` → `data.read` → `data.map` → `email.classify` → `calendar.find` → `email.draftReply` → `email.send` → `data.save`; their answer → `llm.extract` → `calendar.create` (attendees from the email) → `data.save { stage }`, `notify.telegram` without a time; `schedule` → `email.awaiting` → `data.read` → `data.map` → `email.draftReply` (a nudge) → `email.send` | the Meetings App ([meetings.yaml](../examples/apps/meetings.yaml)) with [meetings.yaml](../examples/apps/meetings.yaml), [meeting_nudge](../examples/apps/meetings.yaml) |
| A request for quotes sent to the suppliers you pick (one batch); their answers read into quotes (price, delivery, terms), side by side on the request's page; the one you accept told and the others thanked, each email approved first and only to your suppliers' addresses | `entity.action` → `data.read` (a `mine` type: the addresses) → `data.map` → `email.send` (one batch) → `data.save`; `schedule` → `email.fetch` → `data.read` → `data.map` (an answer by its thread) → `llm.extract` → `data.save { stage }` → `notify.telegram`; `entity.action` → `data.read` → `email.send` (accept), `email.send` (the others) → `data.save { stage }` | the Quotes App ([quotes.yaml](../examples/apps/quotes.yaml)) with [quote_ask](../examples/apps/quotes.yaml), [quote_read](../examples/apps/quotes.yaml), [quote_accept](../examples/apps/quotes.yaml) |
| People applying by email, their CVs kept and each scored against your open roles; every working day you pick who to invite; the invitations and a kind no to the others approved as two batches; one candidate invited later from its button; candidates by stage | `schedule` → `email.fetch` → `data.read` (your roles) → `email.classify` → `file.keep` → `data.save` (the CV attached) → `file.read` → `llm.extract` (the role) → `llm.score` (against the role, one applicant at a time) → `data.save` → `gate.review` → `llm.generate` → `email.send` (invitations), `email.send` (the others) → `data.save { stage }`; a new candidate's Invite button: `entity.action` → `data.map` → `llm.generate` → `email.send` (to the candidate's address: a target from data, ticked the first time) → `data.save { stage }` | the Hiring App ([hiring.yaml](../examples/apps/hiring.yaml)) with [applications.yaml](../examples/apps/hiring.yaml), [invite_candidate](../examples/apps/hiring.yaml) |
| Open tenders and grant calls from a portal (a recipe) and a feed, the new ones scored against your profile; you pick the ones to apply to, each form found and filled from your profile and your company document, and you press the final button; one tender applied to later from its button | `schedule` → `browser.extract` (a recipe), `http.fetch` (a feed) → `data.map` → `data.dedupe` → `data.read` (your profile) → `llm.extract` → `llm.score` (against your profile) → `data.save` → `data.filter` → `gate.review` → `browser.mapForm` (`about` the call, `document`) → `browser.fillAndSubmit { stopBeforeSubmit }` → `data.save { stage }`; a new tender's Apply button: `entity.action` → `data.read` (your profile) → `browser.mapForm` → `browser.fillAndSubmit { stopBeforeSubmit }` → `data.save { stage }` | the Tenders App ([tenders.yaml](../examples/apps/tenders.yaml)) with [tenders.yaml](../examples/apps/tenders.yaml), [apply_tender](../examples/apps/tenders.yaml) and a portal's recipe ([example-tenders.yaml](../recipes/example-tenders.yaml)) |
| Your repositories' new releases (their public release feeds), a short post drafted for each, edited and approved at the gate, then posted to your Mastodon account (its address and encrypted token are yours) and your Bluesky account (a shorter post, the release as a link card; a login with its app password only when there is one to post) | `schedule` → `data.read` → `http.fetch` (forEach: a literal host, the repository in the path) → `data.map` → `data.dedupe` → `llm.generate` → `data.save` → `http.request` (a `mine` address, its encrypted token in a header) → `data.save { stage }`; Bluesky: `data.read` (a `mine` type) → `llm.generate` → `data.map` (each record, its card) → `http.session` (the app password; the token kept sealed) → `http.request` (the token in a header) → `data.save { stage }` | the Announcements App ([announcements.yaml](../examples/apps/announcements.yaml)) with [announce.yaml](../examples/apps/announcements.yaml) |
| Links you forward to yourself with #link and your feeds' items, collected over the week; on Friday the ones you pick written up as the issue, one email per Subscriber (not the ones who unsubscribed, by a reply or their mail app's Unsubscribe button, nor addresses that bounced) approved as one batch, sent 100 an hour | `schedule` → `email.fetch` (its `bounce`) + `data.read` (your Feeds) → `http.fetch` (forEach, each Feed's url) → `data.map` → `data.dedupe` → `data.save` (Links, Unsubscribed, Bounced); then `schedule` → `data.read` → `gate.review` → `llm.generate` → `data.save` → `data.read { where: email nin … }` (a `mine` address) → `email.send { listUnsubscribe }` (forEach, one batch, `limits: 100/hour`) → `data.save { stage }` | the Newsletter App ([newsletter.yaml](../examples/apps/newsletter.yaml)) with [collect_links](../examples/apps/newsletter.yaml) and [newsletter_issue](../examples/apps/newsletter.yaml) |
| Keep your bills, with a reminder before they're due, a message when one is well above the sender's usual, and the ones due soon every morning | `email.fetch` → `email.classify` → `email.attachments` → `llm.extract` → `data.map` (its key and month) → `data.save` → `data.map` → `calendar.create`; `data.history` (`vsMedian`) → `data.filter` → `notify.telegram`; `schedule` → `data.read` → `data.map` → `notify.telegram` | the Bills App ([bills.yaml](../examples/apps/bills.yaml)) with [bills.yaml](../examples/apps/bills.yaml), [due_soon](../examples/apps/bills.yaml) |
| Keep your trips' bookings from email, with a reminder the day before each, a weather briefing three days before a trip and a packing list on a button | `email.fetch` → `email.classify` → `llm.extract` → `data.map` → `data.save` → `calendar.create`; `entity.changed` → `data.map` → `flow.later` / `flow.cancel`; `http.fetch` (Open-Meteo) → `data.read` → `llm.generate` → `notify.telegram` | the Trips App ([trips.yaml](../examples/apps/trips.yaml)) with [trip_bookings](../examples/apps/trips.yaml), [trip_booking_reminders](../examples/apps/trips.yaml), [trip_countdown](../examples/apps/trips.yaml), [trip_briefing](../examples/apps/trips.yaml), [packing_list](../examples/apps/trips.yaml) |
| Freelance work: inquiries become scored leads, a proposal and a payment reminder to a client you added, an invoice draft for a won lead, watched until paid | `email.fetch` → `email.classify` → `data.read` → `llm.extract` → `llm.score` → `data.map` → `data.save`; `entity.action` → `data.read` (a `mine` type: its address may be a target) → `llm.generate` → `email.send` → `data.save { stage }`; `entity.changed { stage: won }` → `data.map` → `data.save`; `data.read` → `data.map` → `data.save { stage: overdue }` | the Clients App ([clients.yaml](../examples/apps/clients.yaml)) with [client_inquiries](../examples/apps/clients.yaml), [proposal.yaml](../examples/apps/clients.yaml), [lead_won](../examples/apps/clients.yaml), [overdue_invoices](../examples/apps/clients.yaml), [payment_reminder](../examples/apps/clients.yaml) |
| Find a place to rent: new listings marked against what you look for, price drops on your favorites, a request for a viewing to an agent you added, the viewing in your calendar | `browser.extract` → `data.history` → `data.dedupe { againstType }` → `llm.classify` → `data.map` → `data.save`; `entity.action` → `data.read` (a `mine` type) → `llm.generate` → `email.send` → `data.save { stage }`; `entity.changed { field }` → `calendar.create` | the Apartments App ([apartments.yaml](../examples/apps/apartments.yaml)) with a listing site's recipe ([example-listings.yaml](../recipes/example-listings.yaml)), [listings.yaml](../examples/apps/apartments.yaml), [ask_for_viewing](../examples/apps/apartments.yaml), [viewing.yaml](../examples/apps/apartments.yaml), [compare_favorites](../examples/apps/apartments.yaml) |
| Keep your online orders from the shops' emails, each email merged into its order, with a reminder before the return window closes | `email.fetch` → `email.classify` → `data.read` → `llm.extract` → `data.map` (merged into the saved data item) → `data.save`; `entity.changed` → `data.map` → `flow.later` / `flow.cancel` | the Orders App ([orders.yaml](../examples/apps/orders.yaml)) with [orders.yaml](../examples/apps/orders.yaml), [return_window](../examples/apps/orders.yaml), [return_reminder](../examples/apps/orders.yaml), [return_request](../examples/apps/orders.yaml) |
| Keep what you pay for every month or year, with its price history, a reminder before a trial ends or a yearly renewal, and a monthly review | `email.fetch` → `email.classify` → `data.read` → `llm.extract` → `data.map` (merged, a month's price) → `data.history` → `data.filter` → `data.save`; `entity.changed` → `data.map` → `flow.later` / `flow.cancel`; `data.read` → `data.map` (totals per currency) → `llm.generate` | the Subscriptions App ([subscriptions.yaml](../examples/apps/subscriptions.yaml)) with [subscriptions.yaml](../examples/apps/subscriptions.yaml), [renewal_watch](../examples/apps/subscriptions.yaml), [renewal_reminder](../examples/apps/subscriptions.yaml), [subscription_review](../examples/apps/subscriptions.yaml), [cancel_subscription](../examples/apps/subscriptions.yaml) |
| Your car's papers and services: told a month and a week before one runs out (or 1 000 km before a service) and when it's renewed, each date in your calendar | `data.read` (two `mine` types) → `data.map` (days and km left) → `data.alert` → `notify.telegram`; `entity.changed { field }` → `data.map` → `calendar.create` | the Car App ([car.yaml](../examples/apps/car.yaml)) with [car_papers_due](../examples/apps/car.yaml), [paper_in_calendar](../examples/apps/car.yaml) |
| Tasks by due date and tag (a calendar of due days; `/task Buy milk #errands`), open until done, added from your phone, the ones due told every morning | `telegram.command` → `data.map` → `data.save`; `schedule` → `data.read` → `data.map` → `notify.telegram` | the Tasks App ([tasks.yaml](../examples/apps/tasks.yaml)) with [task_from_telegram](../examples/apps/tasks.yaml), [tasks_due](../examples/apps/tasks.yaml) |
| Notes with a photo and tags (`#tag` in `/memo`), newest first, by tag or day on a calendar, kept from your phone | `telegram.command` → `file.keep { telegram }` → `data.map` → `data.save` | the Memos App ([memos.yaml](../examples/apps/memos.yaml)) with [memo_from_telegram](../examples/apps/memos.yaml) |
| Receipts, warranties and contracts read from their photo or PDF (sent from your phone too), a warranty's end in your calendar, a claim (its receipt attached) or a cancellation to the merchant you chose, a reminder before a contract's notice runs out, last month's expenses to your accountant with their documents (and the month's bills, from your Bills App when you have one: `uses:`) | `telegram.command` → `file.keep { telegram }` → `data.save`; `entity.changed { field: document }` → `llm.extract { files }` → `data.map` (what it can't read as `null`, to clear it) → `data.save`; `entity.changed { field: warranty_until }` → `data.map` → `calendar.create`; `entity.action` → `data.read` (a `mine` type: its address may be a target) → `data.map` → `flow.later` / `flow.cancel`; `schedule` → `data.read` → `data.map` → `gate.review` → `data.map` → `email.send` (to `{{setting.accountant}}`, `attachments`) | the Papers App ([papers.yaml](../examples/apps/papers.yaml)) with [paper_from_telegram](../examples/apps/papers.yaml), [read_paper](../examples/apps/papers.yaml), [warranty_in_calendar](../examples/apps/papers.yaml), [warranty_claim](../examples/apps/papers.yaml), [contract_cancel](../examples/apps/papers.yaml), [contract_watch](../examples/apps/papers.yaml), [contract_reminder](../examples/apps/papers.yaml), [expense_report](../examples/apps/papers.yaml) |
| Your projects' GitHub variables and secrets kept here (secrets encrypted) by path and environment, sent to a repository, one of its environments, an organisation or Dependabot when you press Sync, with the token of its GitHub owner (a credential field); a later path overrides an earlier one; never deletes | `entity.action` → `data.read` → `data.map` → `http.fetch` (the public key, the variables there) → `http.request` with `{{item.secret \| sealedBox: key.json.key}}`, `onError: continue`, auto-approved (§2.3) | the Lockbox App ([lockbox.yaml](../examples/apps/lockbox.yaml)) with [lockbox_sync](../examples/apps/lockbox.yaml) |
| Your monitors (web addresses, what their page must say, ports, ping; on your network too) checked every five minutes, with their response times and their uptime over 7 and 30 days (from their incidents), an incident after a number of failed checks in a row you choose; push monitors, a job of yours reporting up or down by webhook, down too when its report is late; a certificate told once before it expires and once renewed; incidents on what you run, each resolved when its cause is gone: a monitor down, a database check above 0, the database out of reach; a monitor's runbooks (your restart or redeploy webhook) proposed when it goes down; a GitHub issue after you approve it, in the monitor's repository (or the default one) with its GitHub owner's token, and the week in numbers | `schedule` → `data.read` → `http.check`, `net.check` → `data.map` → `data.save`, `data.history`, `data.alert` → `notify.telegram`; `{ webhook: token }` → `data.read` → `data.map` → `data.save` (the push monitor's report, or the outside monitor's incident); `db.query` → `data.alert` → `data.map` → `data.save`; `run.finished { status: [FAILED] }` → `data.save`; `entity.action` → `data.read` (repositories, GitHub owners with a credential field) → `data.map` → `http.request` → `data.save { stage }`, `notify.telegram` when there is none; `entity.changed { stage: open }`, `entity.action` → `data.read` (a `mine` type, its encrypted token in a header) → `http.request` → `notify.telegram` → `data.save { stage }` | the Server ops App ([server-ops.yaml](../examples/apps/server-ops.yaml)) with [check_monitors](../examples/apps/server-ops.yaml), [monitor_alerts](../examples/apps/server-ops.yaml), [database_check](../examples/apps/server-ops.yaml), [database_down](../examples/apps/server-ops.yaml), [incident_issue](../examples/apps/server-ops.yaml), [ops_week](../examples/apps/server-ops.yaml), [fix_offer](../examples/apps/server-ops.yaml), [fix](../examples/apps/server-ops.yaml) |
| Tell you when a watched product is worth buying: a shop at or under your target, the lowest in 90 days, back in stock, with the cheapest shop named | `data.read` (your Products and Shops, `mine` types) → `page.data` (forEach, a Shop's page: no `allowedDomains`) → `data.map` (what each page offers) → `data.map` (the variant wanted, the cheapest in stock) → `llm.extract` (only a page without product data) → `data.map` → `data.save` → `data.history` → `data.alert` → `data.map` → `notify.telegram` | the Prices App ([prices.yaml](../examples/apps/prices.yaml)) with [prices.yaml](../examples/apps/prices.yaml) |
| New releases of your stack, with a page and buttons | `http.fetch` → `data.save` → `llm.summarize` → `notify.telegram` | [release_watch](../examples/apps/releases.yaml), [release_notes](../examples/apps/releases.yaml) |
| Open a GitHub issue when a pipeline fails, after you approve it | `http.request` on a `run.finished` trigger | the Releases App ([releases.yaml](../examples/apps/releases.yaml)) |
| Tell you when a table grows much faster than usual | `db.query` → `data.history` → `data.alert` → `notify.telegram` | [table_growth](../examples/apps/tables.yaml) |
| An evening summary of everything | `notify.digest` | [daily-digest.yaml](../examples/system/daily-digest/daily-digest.yaml) |

### What it can't do

- Anything that isn't a catalog step. The builder can only combine these steps; it can't write code. It reads any
  API with `http.fetch` and changes things with `http.request` (with a key from a credential), always after you
  approve.
- Send, submit, upload or create events without your approval.
- Message anyone on Telegram but you.
- Read hosts that aren't allowed, or private network addresses (a check only asks whether an address you typed
  answers, §2.3).
- Pay bills, move or delete emails, or mark them read.
- Reach a server on your private network or VPN (Home Assistant, a NAS) with `http.fetch` or `http.request`. A
  database there is reachable with `db.query`, because its credential names the host.
- Write to a database: `db.query` only reads.
- Send an `http.request` without your approval, or follow its redirects.
