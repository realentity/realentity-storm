# RealEntity Storm

<img src="../apps/web/public/logo.svg" alt="" width="64" height="64">

**Storm** for short; part of [RealEntity](https://github.com/realentity). Formerly AI ME.

A personal, self-hosted agent that reads email, finds jobs, prepares replies, fills forms and uploads files on your behalf. **You describe what you want in a chat, the app compiles it into a structured pipeline, and nothing leaves the system without your explicit "Act".** The agent learns from how you edit its proposals.

Runs on a server of your own (Linux + Docker), inside your private network.

---

## 1. Core principles

1. **Describe in chat, run as structure.** Pipelines are authored in natural language and compiled into a validated definition built only from a fixed catalog of step types. Runs execute that definition, not prose.
2. **Propose, never act blindly.** Every side-effect step is preceded by a gate that shows the exact content to be sent or submitted: email body, every form field value, every file to upload, the target URL. You review it, edit it if needed, and press **Act**.
3. **Watchable execution.** Browser runs are visible live inside the React app. You can take over at any moment (CAPTCHAs, 2FA, unexpected dialogs) by clicking and typing directly on the site.
4. **Untrusted input is data, not instructions.** Emails, web pages and downloaded files can never trigger actions by themselves. The LLM only proposes. A policy layer decides what a step is *allowed* to do. Storm keeps two kinds of values apart: what you wrote (fields of `mine`, a type of mine's items, addresses you typed, the targets in your pipelines) is trusted and may be a target of a side effect; everything else (an email, a page, a webhook call, LLM output, what a pipeline or a program through the public API wrote) is data, never a target. The compiler checks it before a pipeline runs (§2.3). M81: a program with an access token writes data too; a field of mine needs its token's `changeMine` right, given on purpose (docs/api.md).
5. **Secrets never reach the LLM.** Credentials are stored encrypted in PostgreSQL (envelope encryption, root key in `.env`). The LLM only sees references like `{{cred:linkedin}}`, and the worker decrypts them at the moment of use.
6. **Everything is recorded and versioned.** Every run keeps the pipeline version it ran, its steps, inputs, outputs, screenshots and Playwright traces.
7. **Learn from your decisions.** Each approve, edit or reject is stored and feeds future drafts (few-shot retrieval + approved rules).
8. **Private network only.** Not exposed to the internet. Access goes through a private network or VPN (e.g. Tailscale).

---

## 2. Pipelines

### 2.1 Authoring a pipeline in chat

The chat is how a pipeline is **authored**, not how it **runs**. A builder LLM turns your description into a pipeline definition, using the step catalog (§2.3) as its only building blocks.

```text
You (chat): "Every weekday at 8, check jobs.example.com for senior .NET
             roles, remote or in my city, skip agencies, score them against
             my profile and send me the top 10. For the ones I approve,
             prepare a tailored CV and cover letter and fill the application."
     │
     ▼
Pipeline builder (LLM, step catalog as tools)
 ├─ asks clarifying questions ("Minimum score? Which CV is the base?")
 ├─ flags missing pieces ("No recipe for jobs.example.com yet; we'll create one together")
 └─ produces a pipeline definition (JSON, validated with zod)
     │
     ▼
Review screen: readable plan + step graph + diff vs previous version
     │
     ▼
Dry run (no side effects, shows what *would* be proposed) → Save as v1 → Enable / schedule
```

**Why compile instead of interpreting prose on every run:**

- **Safety:** the policy layer knows up front what a pipeline can do ("sends email to recruiters, never uploads files"). Gates are inserted automatically.
- **Repeatability:** the same steps run every time, and only the content changes.
- **Learning per step:** edits on a "draft reply" step feed that step's examples and rules.
- **Diffs:** every change is a visible version (v3 → v4), and runs reference the exact version they used.

### 2.2 Pipeline definition

Stored as JSON, shown in the UI as a readable plan. Example (YAML for readability):

```yaml
title: Daily .NET job search
app: job_search                     # its App, by its acronym: its Jobs, what was seen, scored and applied to
trigger: { schedule: "0 8 * * 1-5", tz: Europe/Sofia }
steps:
  - id: search
    type: browser.extract          # headless
    with:
      recipes: [jobs_search]
      params: { category: net }   # a list runs one search per value
  - id: dedupe
    type: data.dedupe
    with: { from: "{{search.items}}", key: url, againstType: job }
  - id: filter
    type: llm.classify
    with:
      items: "{{dedupe.items}}"
      instruction: "Exclude recruitment agencies."
  - id: score
    type: llm.score
    with: { items: "{{filter.kept}}", against: profile, top: 10 }
  - id: shortlist
    type: gate.review               # you pick which jobs proceed
    with: { items: "{{score.top}}", mode: select }
  - id: map
    type: browser.mapForm           # read-only: reads the form, types nothing, attaches nothing
    forEach: "{{shortlist.selected}}"
    with:
      url: "{{item.url}}"           # the posting: its form, or the one behind its Apply button
      cv: cv_main                   # your stored CV (Profile page), by its acronym, for the CV field
      about: "{{item}}"             # what it applies for, for the answers
      message: "Why this role fits me, from my profile only, 2-3 sentences."
  - id: approve
    type: gate.act                  # every field value, every file, target URL; you press Act
    forEach: "{{shortlist.selected}}"
    with: { for: apply }
  - id: apply
    type: browser.fillAndSubmit     # headed, watchable; executes exactly the approved payload
    forEach: "{{shortlist.selected}}"
    with:
      url: "{{map.formUrl}}"
      fields: "{{map.fields}}"
      files: "{{map.files}}"
      stopBeforeSubmit: false
limits:
  browser.fillAndSubmit: 10/day
```

**Definition rules:**

- `{{stepId.field}}` references outputs of earlier steps. The compiler validates references and types against each step's zod output schema.
- `forEach` fans a step out over a list. Each item gets its own proposal and approval. Steps that iterate over the same list are aligned per item: inside them, `{{prepare.cv}}` is the current item's value (elsewhere it is the list of all items' values), and an item rejected at a gate skips the following steps for that item.
- **Gates:** a `gate.act` names the side-effect step it approves (`with: { for: apply }`), comes before it and iterates over the same items. Its proposal is that step's exact resolved input. Authors may place gates explicitly; the compiler **inserts** one (`<step>Gate`) before any side-effect step without one. In v1 gates can't be removed, only added.
- **Map → gate → act:** steps that interact with external forms are split into a read-only mapping step that produces the payload, a gate, and a single side-effect step that executes it. No browser is held open while a proposal waits for you.
- **Attaching a file counts as an upload.** Any step that selects files on an external site is a side-effect step, since many ATSs upload on file selection.
- **Limits:** a pipeline may declare rate limits for its side-effect step types (`limits: { browser.fillAndSubmit: 10/day }`, `N/day` or `N/hour`, a rolling window), counted over its own runs. Settings hold global caps per step type, counted over every pipeline. When a limit is reached, the run waits (`Run.resumeAt`) and continues once the window allows. So a list goes at a pace (M59-T7): the Newsletter's issue to hundreds of Subscribers, approved as one batch, is sent 100 an hour (`email.send: 100/hour`), the run waiting between; no other pacing is needed. Its emails carry a `List-Unsubscribe` address (`mailto:` only), and `email.fetch` reads a delivery report's bounce from the report itself (RFC 3464), so an address that doesn't exist is left out like one that unsubscribed.
- **App (`app`, M30):** a pipeline belongs to an App (M77: always; a small App of its own when it connects to nothing), which groups data types and the pipelines that write, read and watch them (Job Search: a Job type with its fields and their kinds). The App it is in is held by id (M72-T10, references by id: never found again by a name): a save keeps it, its text naming the App by its acronym; a text naming another App, or none, is asked first (409, with what the text names, what has that acronym and the App it is in, for a selector; the answer is sent as `bindings.app`, by id), and with none held it is the App the text names. The pipelines a version names (a `run.finished` trigger, a `flow.later`, an App's button) are held the same way (`refs.pipelines`, `AppRefs`, `pipeline-refs.ts`). M74-T2c2: the text names each by its acronym, which never changes: bare, a pipeline of the same App (M77-T3c2: only); `app/pipeline`, another App's (`pipelineNamed`). The one held is kept; one that named no pipeline when it was saved and names one now is asked (`bindings.pipelines`, by the reference in the text); one new in the text is the pipeline it names, when there is one. In the pipeline editor (Save, Dry run, Try up to here) and the designer's Save, each question is a selector (`ReferenceQuestions`): the one it names now, or none; what is chosen goes on with the same try, by id, and with each later save, dry run and check while the text names the same. On the cards, its App, a `run.finished` trigger's pipeline and a `flow.later`'s are picked from lists that show what each is bound to, by id (a reference bound to none says so; a pipeline lists only the saved ones, not itself); a pick writes the acronym in the text and binds it by id, so a save asks nothing of it. The designer lists what its buttons start, picked the same way (a pick writes the acronym in each button that names it): its check (`POST /api/apps/check`) takes the picks and says what each reference is bound to, what a save would ask, and a button bound otherwise as a change; a draft has no such list, since Save all takes no picks and keeps them as held. The builder's proposal card says by id what its Save all changes: the user's App, under its title now and linked (a new title said), or a new App, and each saved pipeline it changes the same way; an App saved meanwhile with the proposal's title is not taken for it. Nothing binds itself later: a reference to none starts none (a button, a trigger and a `flow.later` say so) until the user chooses one, which is a version of its own though the text is the same; only a save of several (Save all, an import) binds what it saved among itself, as the App is saved ahead of its pipelines. A save of several asks nothing: what another save would ask it keeps as held (one bound stays so, a reference bound to none stays unbound) and says in the version's change summary; the user changes it with the pickers in the editor or the designer (decided 2026-12-04). A new title changes no reference, so nothing follows a rename. Its `data.save { type }` writes entities (each field read as its kind; fields marked `mine` are yours and never written by a pipeline; one rule for every kind of value, M72: a field an item doesn't give, or gives as another kind, stays as it was, `null` clears it, and `""` clears text), `data.read` reads them back, and `{ on: entity.changed }` starts it when one changes. The compiler checks every type and field against the App's current version, and a new App version that would break one of its pipelines is refused, naming it. A type can be drafted from what a dry run of the source gave (the App designer's *Try the source*). The App designer (M35) shows an App as its types, stages and pages, with the YAML a tab away; it is checked as you type (`POST /api/apps/check`), each problem on its tab and at its line, with the pipelines a change would break and what it changes, before Save. A new App starts empty or from one in pipelines/apps. Its types are tables, a row per field (kind, label, required, mine, an enum's values, a money field's currency; M76: its control, only those its kind has, a select's source, a list of text's values, with a line of how it is read, entered and filtered), the key and title picked from them; a rename is made wherever the App uses it, and what a change would break is in the check before Save. Stages are a diagram: states as boxes, each move an arrow coloured by who may make it (you, a pipeline, both), drawn by dragging from one state to another. Its pages are made on the Pages tab (M37): each type's list and own page shown with what they show by default, its menu name, columns, a due badge, filters, search, sort, groups and their totals (also one of only some entities, such as Unpaid), and the own page's sections set with controls (M65: also a list field's options, what it holds, text or refs, unique and case-sensitive; M76: a page says only which fields it shows and filters, each drawn by its field's control); the first change writes the page into the YAML, and Back to the default takes it out. Under them, a preview draws the pages as the draft would (`POST /api/apps/preview`): the list with your entities of the type, or made-up ones from its fields while it has none, and the first one's own page; a heading dragged moves its column, clicked sorts by it, its button groups by it. A type can start from a sample you paste (JSON as an API gives it) or a dry run's step: its fields as rows to keep, rename or leave out. Apps and pipelines import and export as YAML files (M35-T5): one file holds an App with its pipelines (`app:`, `types:`, `pages:`, and `pipelines:` by a key of the file's own: capabilities.md §2.5), checked whole (what would be new, a next version, the same) and saved App first, or not at all. When some of it is there you choose: update it, or install a copy under a free App title and acronym, its pipelines under free acronyms (`freePipelineAcronyms`: a pipeline's is free among all the user's), what names them following. M74-T2c3: a pipeline is saved under its own title (no "<App> · <title>"; titles may repeat), and what an import updates is found by acronym: the user's pipeline of that acronym in the same App; one in another App is never replaced, the file's gets a free acronym instead. M74-T3: a copy's App acronym is proposed free and the user may choose another before Import (`acronym` in the request; one of theirs refused, a copy is never an update); the check lists what the file names outside itself, read as its save binds it (`outsideOf`: `pipelineNamed` with the file's own pipelines first; a use by the App of its acronym that has its type), each with what it is now or none; and each pipeline of the file is saved as its own item, in order, never matched by title. A pipeline is edited as cards too (M36): its trigger (a schedule as days and times), then a card per step from the catalog, its inputs a form made from the step's schema, its problems on it; beside each input, the data the trigger and earlier steps give that fits it, written as `{{step.field}}` (for a side effect's target, only what may be one). *Try up to here* under a card (M37) dry-runs the pipeline up to it (`POST /api/pipelines/dry-run { stopAfter }`: no side effects, the steps after it not run), shows on each card what its step gave, and the data picker of the cards after it offers the fields of what really came, where the catalog doesn't name them. A `data.mapTo` card opens its mapper (M75-T2, `MapToMapper`): the type's fields and their paths, a sample item as a tree (what its `items` names in the last try, or JSON pasted, kept in the browser only) where a value clicked is the picked field's path, and the sample mapped as the type's pages show it, by the shared `mapItems` the step runs, so the page and the run agree. The builder (M75-T5) puts outside data onto a type with `data.mapTo` (`data.map` for what computes): its `draft_type` gives, with the type it drafts, each field's path in the items (`draftMapping`), it asks the user whether to propose the mapping or leave it to them, and a proposal (an App's or a pipeline's) lists each mapper field by field (field ← path, `mappingsOf`, in its type's order: the stored definition is jsonb, which keeps no order of keys) to check before it is saved; once saved, each opens its mapper (the editor's `?map=<step>`; a saved App proposal keeps its pipelines' ids, `savedPipelines`). Under your Apps, examples to start from (M40, examples/apps): an App with the pipelines that fill it, what it needs set up (ticked when it is), its map, and Install, which asks first, saying what it adds and what is left to set up (its pipelines off; twice, two); its page then lists what is left: the needs, each pipeline tried and switched on. Deleted from its page, an App is uninstalled (`POST /api/apps/:appId/uninstall`): its pipelines go with it, with their runs, and its versions, entities and files; its own buttons starting them don't hold it back, a run still going or another App or pipeline starting one does. The starter, Releases to read, needs nothing set up. Row 54: your Apps and the examples are shown by the App's `category` (free text in the App, one each; matched trimmed and without case, by `groupByCategory` in the shared package, the same on both; none is Other, last; Storm's own Apps after them; a group folded is remembered in the browser). Row 50: an App installed from one keeps, in `Apps.example`, a fingerprint of the example's file and which pipeline each of the file's became (by its key there, by id); its page says when the example Storm ships is another file now, and **Update from the example** (`ExampleUpdatesService`) is an import of the example under the App's own title and acronym and its pipelines' acronyms, checked whole and saved all or nothing as every import, refused unless it saves exactly that App and those pipelines; a new version never switches a pipeline on or off, and nothing is deleted (what the example no longer has is kept and listed, and must still compile). Beside both editors, Ask the builder (M38) sends what is open there, saved or not, and what you are on; Use puts its proposal in the editor with what it changed marked, to save from there. An App's page draws its map (M37, `GET /api/apps/:appId/map`): in four columns what starts its pipelines, the pipelines, its types and its pages, with arrows for which pipeline writes or reads which type (data.save, data.read; M68-T1: data.mapTo writes the type it puts items onto; M71: no step has a type of its own), what a change of a type or a page's button starts; a box opens what it is. The Data page (M68, `/data`, read from `GET /api/data`) lists every type of every App of mine by App: its items' count, its fields (kind, required, mine, encrypted), the Apps that use it and the pipelines that read, write or watch it (its own App's, and those reading it through a use); Storm's own Apps have no types. A type opens its page (`/data/:appId/:type`): the same, and its items as its App's list shows them (search, filters, tabs), read-only (no add, buttons or stage moves); a row opens the item in its App, and links lead to the App's list and its designer. The logic is the api's (`DataService`, the App pages' `TypeItemsService`), with no HTTP in it; the web app only draws it. M68-T3: a list's columns, sort and groups reach one step through a ref (`account.bank`, `bill.amount`): the api reads what its refs point at once per list (a use's: the chosen App's declared fields) and puts each value on the row by its path (`through`), which `fieldOf` reads first, so sorting, groups and the web app's table take it as the row's own. M68-T4: the CSV of a list is the api's too (`?format=csv` on the list's endpoint; `type-csv.ts`, plain functions): the same list as JSON gives, every row and not a page, each value as the table shows it; the web's *Copy* and *Download* only fetch it. Every type gets a list, a tab of its App once the App is opened from its tile on Home, and a page per entity (M31), by default from its fields; the App's `pages` set columns, filters (enum and yes/no fields), search, sort, groups with totals per currency (a date's month or year) and an entity's sections and history chart. A type may have stages (M32): states and the moves between them, made by you on the entity's page or by a pipeline's `data.save` where `by: [pipeline]` allows (never back by an email re-read), with the date each was reached; your (`mine`) fields are edited on its form; a type marked `mine` is written only by you (added, edited, deleted on its pages) and its fields may be a side effect's target; a field of a type pipelines write may be one only as a target from data (M59-T5: approved once in Storm, then known to the App, §3); buttons start pipelines, an entity's with the entity (`{ on: entity.action }`) while its `when` holds. An App's saves and the changes of its data go one at a time (M72): a save of the App has it to itself; `data.save`, `file.keep`, your edits, uploads and a list moved into a type share it, beside each other but never during a save. They are PostgreSQL advisory locks of the transaction (`app-lock.ts`), given in the order asked, so data.saves one after another never keep a save of the App waiting; each reads the App only once it has the lock. What is changed is locked before it is read too, item by item, so an edit isn't lost, a file it adds isn't taken for one nobody has, and key rotation, which takes no lock of the App, neither writes over a change nor is written over. A wait that is too long fails with nothing changed (20 seconds in the api, 11 minutes in the worker). Pipelines are told of a change, and a file replaced goes from disk, only after its transaction. A save of one of its pipelines has the App to itself too (both Apps, when it moves from one to another) and compiles it once it does; a pipeline in no App takes no App's lock. Each save adds a save point to its App (`AppSavePoint`, `save-points.ts`): the versions of the App and its pipelines that belong together, written last in the transaction, so a save of several (Save all, an import) adds one. An App last saved before there were save points first gets one of its versions just before its next save; older combinations aren't guessed. A pipeline deleted since stays in them by its title. A save, a dry run and the discarding of a pipeline's draft lock its row first, so a draft that is being saved isn't replaced or deleted. Of two transactions that wait for each other, the one PostgreSQL stops answers to try again, with nothing saved. Restore (an App's page, `app-restore.service.ts`) lists the save points, then the versions from before the first of them, of which only the App can be restored; it shows what one would change (`POST /api/apps/:appId/restore/preview`, nothing written) and opens it as the App's draft, when it has none open. The draft has the App as it was and only the pipelines of the save point that are still in the App and differ now, each changed from its version now, under its title now; Save all saves it, with all its checks and questions. A pipeline deleted since can't be restored and one that is in another App now, or in none, stays there: both are listed. Newer pipelines stay as they are, and Save all refuses what would break one. Where what a button or a pipeline refers to was deleted and another pipeline has that acronym now, it says so. Deleted data doesn't come back; that, and what was left out, is said before the draft is opened and with it until it is saved. It is opened never during a save of the App, nor while the builder answers the user in any chat, and no answer begins meanwhile: an answer changes the draft as it was when it began, so it would replace this one.
- **Another App's types (`uses:`, M66):** a type belongs to the App that defines it; only that App changes its schema and stages, and only its pipelines write it. Types aren't open to every App: pipelines run unattended, give what they read to the LLM and send email, and data kept for one purpose isn't reused for another without consent (an applicant isn't a subscriber). An App reads another App's type only by declaring it under `uses:`, under a name of its own: `from` (the App and type as written in the file), the `fields` it reads, a `help` line, and `optional` when it works without it. Which of your Apps fills each use is a choice kept by id (`AppUses`), made on the App's page; it is made by itself only when exactly one App of the name `from` gives fits, at the moment that becomes so (an install, a rename, a field added), so a choice you cleared stays cleared. A type fits when it has the named fields, none encrypted, a credential, a file or an image. The compiler lets `data.read` read a use, `where` and `sort` on its named fields, the items only those fields (their kinds left open, so a pipeline compiles the same before and after the choice), and refuses `data.save`, `data.dedupe` and triggers on it; what a use holds is never a target in the App, except a field the use lists under `mine:` (M66-T6): `mine` carries over, so a field I typed in the owner may be a recipient or a check's address here, and only a type where it is a field of mine fits (checked at every run, and in the owner's check before it changes). The worker reads the chosen App's entities, only the named fields; it stops, saying why, when a use isn't chosen (an optional one gives no items) or no longer fits. Pages read a use the same way: a page source of one (on its named fields), and a ref to one, whose choices, filter values and titles the api reads from the chosen App's entities, named fields only; a save checks the entity is there. A ref, or a source listing a use's entities by their default id and label, makes the use *identified*: the chosen type's key and title must be among its fields, so everything a use reads stays in its declaration. A ref to a use doesn't `match`. The owner is told before it breaks a use: its draft's check lists the other Apps' uses the draft would no longer fit, and Save asks; deleting it lists the Apps that read it. The map draws a use with the App chosen for it. Where several Apps' types appear together a type is *App › Type*.
- **Policy:** each pipeline version declares what its side-effect steps may target, shown on the review screen and enforced by the policy layer at run time:

  | Kind | Example | Enforced how |
  |---|---|---|
  | Static | `allowedDomains: [jobs.example.com, careers.example.org]` | Fixed list in the definition |
  | Provenance | `recipient: sender(of: fetch.thread)`, `domain: hostOf(item.applyUrl)` | The value must come from that source step's actual output; the LLM can't invent it |
  | Run-time new | A job on an ATS never seen before | The gate highlights **"New domain: X"**; approving can optionally add X to the static list |
  | From data (M59-T5) | `to: "{{trigger.item.email}}"` of a Candidate a pipeline wrote | A field of the App's own type, `{{item.<field>}}` over `data.read`'s items or `{{trigger.item.<field>}}`; the compiler marks it (`policy.provenance` with `data`, the type); it must be known to the App (`ApprovedTargets`) or ticked at this gate, else the step sends nothing (§3) |

  A run goes by the version it started with, but never past the static lists of the pipeline's current version: a
  recipient or domain taken off them since (a save while a send waits at its gate) is refused at the gate or the send,
  saying so; one added since isn't the older run's (M73-T4).

### 2.3 Step catalog

The builder can only use these (the full list, with every input: [capabilities.md](capabilities.md) §1). Each step type is a TypeScript class in the worker with zod schemas for inputs and outputs, and these schemas are what the builder is given (rendered into its system prompt) and what its proposals are compiled against, so a step or parameter it invents never becomes a pipeline.

| Group | Steps | Side effect? |
| --- | --- | --- |
| Email | `email.fetch`, `email.classify`, `email.attachments` (the text of each email's PDFs and documents), `email.draftReply` (a reply, or a follow-up its instruction asks for), `email.awaiting`, `email.send` | `send` |
| Browser | `browser.open`, `browser.extract`, `browser.download`, `browser.mapForm`, `browser.fillAndSubmit`, `browser.upload`, `browser.agent`, `browser.submit` | `fillAndSubmit`, `upload`, `submit`* |
| LLM | `llm.classify`, `llm.score`, `llm.generate`, `llm.summarize`, `llm.extract` (named fields out of an email or page: times as ISO 8601 with their offset); `llm.score` with `examples` calibrates on earlier items and what came of them (Job Search: your Jobs' outcomes, read with `data.read`'s `stageDates`) | no |
| Data | `data.dedupe`, `data.filter`, `data.save` (an App's type, or a collection of yours, with `added` / `changed` / `removed`), `data.history` (a number per key over time: previous, change, min, max, lowest, the usual change and this one against it, the median and this value against it), `data.map` (JSONata over an API's JSON into items: what computes), `data.mapTo` (M75: items of another shape onto a data type, field by field, each by its path), `data.alert` (once when a number crosses a line, once when it is back), `data.read` (an App's entities) | no (internal DB only) |
| HTTP | `http.fetch`: GET without a browser; RSS/Atom feeds become items, JSON stays data, pages become text; only hosts on `policy.allowedDomains`, never private or VPN addresses (also after DNS and redirects); an unchanged address (ETag / Last-Modified, 304) reuses what was read; an API key as `{{cred:<slot>}}` (or a credential field's handle, M57) in `headers` or `query` only (M29). `http.request` (M29): one POST, PUT, PATCH or DELETE with a JSON body, its host a domain target, no redirect followed, keys as in `http.fetch`; an App's encrypted values and credential handles also in its body, opened only as it is sent (§7). `http.session` (M59-T8): a login for one run, no gate: one POST of only what you typed (literals, settings, fields of a type of mine, and a secret), the answer's `keep` fields sealed for the run and its host, the rest never kept; a kept field goes only into `http.request`'s or `http.fetch`'s headers or query, to that host, in that run (§7) | `request` |
| Database | `db.query` (M29): one read of a PostgreSQL database through a database credential (its connection URL, the server among its allowed hosts: the only way to reach a private or VPN address); the query runs as a subquery, through the extended protocol (one statement), in a READ ONLY transaction rolled back afterwards, with a statement timeout and a row cap; values as `$1` from `params` | no (reads only) |
| Pages | `page.data` (M78): a page's machine-readable data, any schema.org type: its JSON-LD nodes (`@type` as `type`, enumerations by name), meta and itemprop values, and its text; without a browser first, in the headless browser when the page refuses that or holds no data (of `types`, when given), its requests and redirects only to the allowed hosts; the hosts as for `http.fetch`. What to make of the data is the pipeline's (`data.map`, `llm.extract` on the text) | — |
| Files | `file.read` (a document's, a download's or an App's file's text: text files, PDFs parsed in a child process, Word documents (.docx) read from their body's XML only, inflated to at most 20 MB), `file.keep` (an email's attachments, a download or a Telegram photo into an App's file field, under `documents/app-files`); your CV and cover letters are uploaded on the Profile page | no |
| Uptime | `http.check`, `net.check` (tcp, ping): whether an address answers, its response time and certificate expiry; the address written in the pipeline or typed by you on a Monitor (M47) | no |
| Topics (§8.1) | `topic.match`, `topic.extract`, `topic.apply`, `topic.tidy`, `topic.index`, `topic.attachments`, `git.changes`, `drive.changes` | no (internal DB only) |
| Notify | `notify.telegram`, `notify.digest` | no (only to you) |
| Calendar | `calendar.find` (your Google Calendar's events in a window), `calendar.create` (an event; with `attendees`, Google emails them an invitation from your account; guests are recipients, like `email.send`'s `to`; the same title at the same start isn't created twice) | `create` |
| Flow | `flow.later` (start another pipeline later with data, once, unless `flow.cancel` with its key or an event matching `cancelOn` cancels it first), `flow.cancel` | no |
| Gates | `gate.review`, `gate.act` | — |
| Notify | `notify.digest`, `notify.telegram` | to you only |

\* `browser.agent` sends nothing itself: what it would submit is the payload of `browser.submit`, behind a gate.

New capabilities are added by writing a new step class, never by the LLM.

**Follow-ups (M22):** `email.awaiting` reads the Sent folder (the one the server marks `\Sent`, else one named like it) and the inbox, read-only, and lists your emails whose thread got nothing back for `afterDays`, matched by Message-ID, In-Reply-To and References, never by subject; automatic addresses (no-reply and the like) are left out, and so is a thread with `maxFollowUps` follow-ups in a row already. It remembers nothing (M71): the pipeline keeps track; the Follow-ups and Meetings Apps keep track in their data items. `email.draftReply` writes the nudge, its instruction asking for a follow-up, in the email's language, and learns from your edits as for a reply (`email.draftFollowUp`, a second draft step with another instruction, is refused, saying so); `email.send` sends it in the thread. See `examples/apps/follow-ups.yaml`.

**Prices (M24):** the **Prices** App (M33, `examples/apps/prices.yaml`) keeps the products you watch, as a `mine` type (a name, a target price and its currency), and the Shops that sell each, another `mine` type: the product, its page and the variant in the page's own words (`size: M, color: Black`). Its pipeline is generic steps only (M71): `data.read` reads the watched products' Shops, `page.data` reads each Shop's page (its data, the browser when the page needs it; M78), a `data.map` lists what each page offers (a ProductGroup's variants, else its Products' offers, else its price meta tags) and another chooses the one wanted (the variant, matched case-blind, colour and Größe as color and size, else by the variant's name; the cheapest in stock, else the cheapest; what exists when the variant doesn't), `llm.extract` reads the price from the text of a page with no product data (only those), `data.map` makes each an Offer (keeping its last price when a page can't be read, with the problem), `data.save` keeps them (a Shop you remove takes its Offer off), `data.history` keeps 90 prices per Offer, `data.alert` tells once when one crosses the target, and `data.map` writes only what's new: a shop at or under the target, the lowest in 90 days, back in stock, naming a cheaper shop when there is one; nothing when nothing changed. Each Offer is listed by product with its price now, and its own page charts its prices. The addresses are yours, entered on the Shop's form, so the pipeline needs no allowedDomains: a field of mine read as it is (`{{item.url}}`) goes to its own host only (§7).

**Bills (M23):** the **Bills** App (M33, `examples/apps/bills.yaml`), generic steps only (M71). `email.classify` keeps the likely bills, `email.attachments` reads the text of their PDFs (up to two, in a child process like `file.read`), and `llm.extract` reads each email with its PDFs: whether it is a bill (an amount to pay, not a receipt or an offer), the issuer, amount, currency, due date, period and reference, never guessing a field the text doesn't give. `data.map` gives each its key (the sender's domain with the reference, else the period, else the due date) and month, and `data.save` keeps it as a Bill, so a reminder email or a retried run updates it, keeping whether you paid it. The new ones with a due date become reminders 3 days before (`calendar.create`, behind its gate); `data.history` over the new ones by sender, with `vsMedian`, tells when a bill is more than 30% above the sender's usual (the median of their last six). *Bills due soon* sends the unpaid ones due within three days, and the overdue ones, every morning. Nothing is paid: a bill's stage moves from due to paid by hand, on its row.

**API data and alerts (M29):** an API's JSON is rarely a list of objects; `data.map` reshapes it with a JSONata expression (Open-Meteo's parallel `hourly.time` and `hourly.temperature_2m` into one item per hour, or one item with the lowest of the next 12 hours). It reads only its input: no network, no code, stopped after a second, and the expression is parsed when the pipeline is saved. `data.alert` checks each item's number against `below` or `above` and remembers, per pipeline, step and key, what is past the line, so an hourly watch tells you once when it crosses and once when it is back past `clearAt` (below 10°, back at 12°), not every hour; its `text` goes into a message with `when`. "Faster than usual" is `data.history`'s `vsUsual` (this change against the median of the earlier ones) into `data.alert`. See `examples/apps/car.yaml` and `examples/apps/tables.yaml`. An API key goes in `http.fetch`'s `headers` (`Authorization: "Bearer {{cred:github}}"`) or `query` (`appid: "{{cred:openweather}}"`), never in the address: a credential of kind API key on the Credentials page, sent only to its allowed hosts, also after a redirect. `http.request` changes something at an API (a GitHub issue, a task, a webhook call): POST, PUT, PATCH or DELETE with a JSON body, behind its gate, which shows the method, address, headers (keys as `{{cred:name}}`) and body; an answer other than 2xx fails the step (see the Releases App's Failed run issue, `examples/apps/releases.yaml`). `db.query` reads your own databases: `connection: "{{cred:app-db}}"` (a credential of kind database: one field, the connection string `postgresql://reader:…@host:5432/app`, whose host becomes its only allowed host; replacing it keeps it on that host), one SELECT, rows as items (counts as numbers, dates as ISO text); see `examples/apps/tables.yaml`. Use a database user that may only read; Storm also refuses anything that isn't a query and reads in a read-only transaction. A trend is seen on an App's page: a list's chart draws a data.history collection above the list (see the Tables page of `examples/apps/tables.yaml`).

**Mappers, read failures and connections (M75):** reading and mapping are two steps. A read (`http.fetch`, `db.query`, the email, Google and Telegram steps) gives the outside system's items as they are; `data.mapTo` puts them onto a type of the App, for each field the path of its value (`issuer.legalName`, `lines[0].amount`, `labels[].name`), each value read as its kind by `data.save`'s rule, an item it can't map left out and said (`invalid`), never saved by a guess; when no item has the key's path the answer changed shape and the step fails. Its items have the type's shape, so the compiler checks the save after it, and a field renamed in the type is renamed in the mapper too. `data.map` stays for what computes. A failed read says its kind (`ReadFailure`, `Steps.failureKind`): `connection`, `auth`, `answer`, `shape`, and `mapping` for the items a mapper left out (§2.6), every secret blanked from what is kept. Every outside request a step makes is logged (§2.6) by its connection, which is no resource of its own: a **connector** (a connection given settings that pipelines share: a session, pages, a rate limit) comes when a case needs one (M59-T8). The glossary has the terms.

**Conditions (`when`):** any step can carry `when: "{{step.field}}"`: it runs only when that value isn't empty (a non-empty list or text, true, a number other than 0); otherwise it is skipped, and so is every later step that uses its output. A watch tells you only about changes this way: `http.fetch` → `data.save` into a type of its App → `llm.summarize` with `when: "{{save.added}}"` → `notify.telegram` (see `examples/apps/releases.yaml`). A run that skipped steps this way says so at the top of its page ("Done, nothing to tell: cheaper.items was empty, so tell was skipped").

### 2.4 Browser steps: recipes vs agent

1. **Recipe steps** (`browser.extract`, `browser.mapForm`, `browser.fillAndSubmit` on a known site) follow saved selectors and flows (a `Recipe` and its `RecipeVersions`). They're fast, cheap and predictable.
2. **`browser.agent`** is a bounded LLM browser agent for sites without a recipe ("find the apply button and fill the form"). It's limited to its start address's site and the pipeline's allowed domains, an action budget (`maxActions`), and a fixed action set (navigate, click, type, select, tick, attach one of the step's `documents`, read, screenshot, finish). It works from the page's outline (one line per element with a ref, its role, name and state, and the text around them), with screenshots only when it asks.

**Agent: map → gate → act, again.** `browser.agent` is read-only, like `browser.mapForm`: it fills the form in its own page and sends nothing. A button that submits a form is refused; every request carrying a value it typed (in the address or the body, plain or encoded) is blocked, so a draft that saves itself as it types stays unsaved; WebSockets are closed; attaching only records which approved document goes to which file field (picking a file is an upload on many sites). It ends with `finish`: **ready** (a form filled, and its final button), **done** (nothing to send: an answer) or **failed**. Its recorded actions, files and final button are the payload of **`browser.submit`**, which you see at the gate (every typed value editable) and which then repeats them exactly in the live browser, without an LLM: each element must still be there with the same role and name, else the run pauses with nothing sent; files are the approved documents, checked by content; a person check is yours; `stopBeforeSubmit` leaves the final button to you. After three failed actions in a row (or when it gives up), Sonnet hands the page as it is to Opus (task `browser.agent.escalation`) in a new conversation with what was done so far; failing again, or reaching the budget (after one last turn to finish), fails the step with what happened.

A list recipe ([packages/steps/src/recipe.ts](../packages/steps/src/recipe.ts)) is data, not code: the list's address with `{param}` placeholders, a selector per item, a selector (and attribute) per field, the field that identifies an item, an optional "no results" selector, and paging by next link or by page number, or on the same page by pressing "Load more" or scrolling to the bottom (each press or scroll a page; the list ends when the button is gone or no new items come within 10 s, and a press that leaves the site fails the read). An optional `detail` section names the field with each item's link and fields to read on that page; `browser.details` opens those pages (after `data.dedupe`, so each new item once, at most 100 a step, at the recipe's pace, on its site only) and adds the fields. A page that fails leaves its item as it was; none of them with the fields fails the step (the item pages changed), without marking the recipe broken, since the list still reads. It never opens a page off its own site (M74-T6c2: the host of its list's address when the recipe was made, without `www.`, stored on the recipe and never changed), reads at most 20 pages, and waits at least half a second between them (1.5 s by default). Example: [recipes/example-jobs.yaml](../recipes/example-jobs.yaml). `browser.extract` uses the latest version; when the page stops matching (nothing matches the item selector, or no item has the required fields), the step fails saying what didn't match, the recipe is marked broken on the Recipes page and in the digest, and you get one Telegram message. A recipe that keeps reading only its "no results" page for 7 days (the site may have changed so that the list looks empty) is told once too, and the Recipes page shows it as quiet, with when it last found something, until it finds items again.

**Teach mode** (Recipes page → **Teach**): a run of a `Teach <recipe>` pipeline (in the Site recipes App, M77) whose `browser.teach` step opens the site in the live browser. You bring it to the list (search, filters, cookie banner) and press Continue. The LLM (the writing model, Sonnet, by default; Settings can choose another) gets the page's outline (tags, classes, links, short texts; long runs of similar elements shortened, no scripts) and proposes a recipe; it is checked on the page: the address rebuilt from the params must be the page's, the items must have the fields, the next page (opened in another tab) must show other items. A list of one item counts (you check what is outlined). What fails goes back to the LLM, up to three times, and the page's outline is the cached start of each ask, so a retry costs a fraction of the first; a fix that fails the same way ends it. The form asks what the list holds (job ads, products, or your own fields) and explains each step. The items it reads are outlined on the page; Continue saves the recipe as the next version, Abort discards it. Recipes can also be imported as YAML, and on a recipe's page every version shows as YAML: Edit (or Edit from here, on an older one) saves your change as the next version, checked like an import, and each version downloads as a file to import elsewhere. **Try** (on a recipe's page) reads the list with the latest version and the params you give, as a dry run of a `Try <recipe>` pipeline, and shows the items there, or what didn't match with a screenshot of the page; a dry run of `browser.extract` leaves the recipe as it is (not marked working or broken, nobody told, no fallback).

**Recipe fallback** (`browser.extract` with `fallback: true`): when a recipe no longer matches its page, the fix already waiting for you is tried first, without an LLM. Otherwise `browser.agent` (read-only, on the recipe's site only, at most 10 actions) brings the page back to the list, and teach mode's recipe writer proposes a recipe from that page, checked on it the same way. The fix is kept on the broken version as a proposal, not as a version: the run reads with it, the Telegram message and the digest say a fix waits, and on the recipe's page you save it as the next version or discard it.

**Application forms** (M10, map → gate → act): `browser.mapForm` opens the posting (following its Apply button when the form isn't on the page) and reads every field, wizard steps included, typing and attaching nothing. Each value comes from your profile (Profile page: plain text, your facts) or, for a free-text question, is written for this job from your profile and the posting only; a question your profile doesn't answer stays empty. Your CV (a stored document, by its acronym: `cv: cv_main`) goes to the CV field, bound by its file's id and SHA-256. A question that checks you're a person ("104-43=") is never sent to the LLM or answered by the step, and a honeypot ("leave this field empty") is never shown or filled. At the gate the form shows field by field: you edit values and attach other documents (a cover letter you wrote; Storm only attaches documents, it doesn't make them). `browser.fillAndSubmit` then opens the form in the live browser and reads it again: a field gone, a new required field, a choice no longer offered or another site pauses the run with nothing sent. It fills exactly what you approved, step by step through a wizard, waits for you to answer a person check, and sends; with `stopBeforeSubmit` you press the final button yourself. A send counts when the form is gone, or (forms sent without leaving the page) a thank-you appears or the form is cleared. The steps fill any application form (a job's, M59-T2: a tender's, a grant call's) with `about` (what it applies for) and a `document`; they move no entity (M71): the App moves its own after (the Tenders App: `data.save { stage: prepared }`), or you do on its page.

**Outcomes** (M16; M71 on generic steps): an application's outcome is set by an email (the Job Search App's *Application replies*: `llm.extract` says which open Job the email is about and what it says, `data.save` moves it as its stages allow) or by hand, moving the Job on its page; each stage's date stays when it moves on, so an interview that ended in a rejection still counts as an interview, and either way it is an `entity.changed` (which can cancel a pending follow-up).

**Facts about you** (M15): what forms ask that only you can say (a salary expectation, a start date, relocation) and your answers, on the Profile page. A fact comes only from you: a form answer you filled in or changed at the gate (short fields, not free text, files or checkboxes), your answer to a question a run asked, or one you write on the Profile page; a page's text or the LLM alone never writes or changes one. `browser.mapForm` and `browser.agent` get your facts with your profile and use one when a field asks the same thing, even worded differently, word for word (the gate shows "from your facts", and which one); a fact the LLM names must be one of yours with your answer, or the field stays empty. A required field neither answers is asked: on Telegram (a reply to the message is the answer) and on the run page; the run waits (up to the takeover timeout, Settings → Runs & browser, then the field stays empty for the gate), and the answer becomes a fact, so the next form doesn't ask again. `browser.agent` asks the same way (M18), with an `ask` tool: at most 3 questions a run, never one about a password, a code, a login or a card (those are yours, in the live view), and it types your answer with source `asked`; the recipe fallback's agent, which only reads, can't ask.

### 2.5 Editing via chat

Each pipeline page has a chat panel bound to that pipeline:

- "Also include remote roles" changes the parameters of the `search` step. It's shown as a diff, and saved as a new version after you confirm.
- "Why did it skip the Acme job?" makes the builder read that run's step outputs and answer from them. Asked in a chat started as a question (*Ask about its runs* on the pipeline's page, *Ask about this run* on a run's: M72), it only reads: a plan, a build and a change are refused in code, whatever it is told.
- Suggestions from the reflection job ("you rejected 8 of 10 agency jobs that passed the filter; tighten it") appear in the same chat as a proposed diff.

**How the builder works** ([apps/api/src/builder](../apps/api/src/builder)): Claude Opus with a cached system prompt: what Storm is made of (the object model of [glossary.md](glossary.md): an App's data types, fields and data items, pipelines, steps, recipes, documents, collections; an id it never sees, an acronym it names everything by, never changed, and a title for people, so a rename is a new title; M74-T7d), how to work and Storm's rules, written (among them that a change an App and its pipelines both depend on, such as a field replaced by another, is three changes, each compiling on its own: the new field added to the App, the pipelines moved to it, the old one removed); a pipeline's and an App's format (every key, its bounds and default, what it means) generated from their zod schemas, triggers and slots included, so a change of a schema reaches the prompt, an App's pages named only (`read_pages` gives them whole); and the step index, one line per step from the catalog (what it is for, its parameters' names, side effects marked). It reads the steps it uses whole with `read_step`. Its tools:

| Tool | What it does |
| --- | --- |
| `create_part`, `edit_part` | A part (M72): the App, or one pipeline. `create_part` writes one whole: a new App, a new pipeline (one of an App joins its draft), or most of one again, saying which in `changes` (its acronym, M74-T7b; null: new, M72-T10). `edit_part` changes one that is there with edits, each at one place by its path (`types.receipt.fields.vat`, `steps.fetch.with.sinceDays`, `pages[list: receipt].columns`): set, add or remove, applied to its YAML with comments kept, all or none, so nothing else in it can change. A change that doesn't compile isn't kept, and the parts changed before it in the message are. Either is compiled at once by the same compiler as hand-written YAML; errors go back to the builder at the part's own places; what compiles (gates inserted, policy derived) is a proposal with its plan, step graph and diff, as before. In an App's chat a pipeline of it joins the App's draft, so a message that changes both keeps both: each part in a call of its own (M74-T7a: no tool writes an App and its pipelines in one). |
| `read_part`, `remove_part` | A part as it is now: as changed in this message, else the editor's unsaved draft, then the chat's App draft, the pipeline proposed in the chat (not one older than the saved version), then as saved. `remove_part` takes out a pipeline added in the chat's draft; a saved one is deleted on its page. |
| `build` | Parts of the plan, one after another without stopping (M72): an App first, then its pipelines, each in model calls of its own, at most 8 a part. They see the plan, the App, the part as it is with the steps it uses whole, the user's recipes, and what the chat says the part needs, not the chat itself; the prompt and the tools are the chat's, so they stay cached. A part's calls can look things up and change that part only (not its acronym, nor its App), and what doesn't compile goes back to them. The chat gets a line for each part: built, begun and not finished, or not built, with why; the parts' own conversations aren't kept. When the App isn't built its pipelines aren't begun; another part that fails doesn't stop the next. All the parts are one App's, or it is one pipeline: parts that would replace each other's proposal, or one made earlier in the message, aren't begun. Their calls count in the message's and the chat's limits; stopped at one, the builder says what isn't finished, and goes on with only that. |
| `check` | What the chat changed and what it affects, checked as its Save would (M72), by the compiler: the App's draft together with the App's saved pipelines as they are now, or the draft of a pipeline in a small App of its own. Also what only a save finds: a name or Telegram command that is taken, encrypted values a field would leave. What Save would refuse are errors; what it would ask about first (other Apps' `uses:` it would no longer fit, what was saved since the draft began) are warnings. It reads, and runs or writes nothing: it says that the parts fit together, not that they work (a dry run shows that). |
| `draft_type` | A type drafted from what a step of a run gave (a dry run of the source), without the LLM: field names and kinds from the real values, and (M75-T5) each field's path in the items, as `data.mapTo`'s `fields`, so the type and its mapper come together. The prompt says outside data goes onto its type with `data.mapTo`, and to ask the user whether to propose the mapping; a proposal lists each mapper field by field (§2.2). |
| `read_step` | Steps whole, from the catalog: every parameter's type, bounds and default, the output fields and the flags (side effect, targets, LLM output), rendered from the zod schemas; with the patterns each is used in (a price watch is `page.data`, then `data.map` and `data.history`). A step it doesn't have is said. |
| `read_pages` | The App format's pages whole, from their schema: a type's list, view, form and report, every key with its bounds and default. They are a third of the App format and only a chat that writes pages needs them, so the prompt names them only. |
| `list_runs`, `read_run` | The pipeline's runs: each step's status, input and output, long texts shortened and marked as data. |

The builder also proposes a whole App with its pipelines (M34), as one proposal saved together, and changes one from *Describe a change* on its page. Nothing the builder does is saved or run: a proposal becomes the next version (or v1 of a new pipeline) only when you press **Save**, a **Dry run** stores it as the draft first, and **Open in the editor** hands it to the YAML editor. It asks back when something essential is open, and says plainly when the catalog has no step for a request (a website before M8) instead of imitating it. A new idea is a conversation before it is a proposal (M70): it talks it through, a few questions at a time with its suggestions, then says back what it will make as its **plan** (`state_plan`, M72; M70's brief, a card in the chat: the App with its types and pages, each pipeline's trigger, what it does, what waits for you and what it sends, for a change what changes and what stays as it is, what you set up after, what Storm can't do of it; M74-T7c: its App, types and pipelines each by acronym, what it is matched with, and title, what you read). It proposes only after your answer: before a plan, the builder refuses its own proposal of a new idea. The plan is kept in the chat's messages, each time it is stated a new version of it; the latest is what is current, shown beside the chat (on the Describe page; above the messages where the chat is in a panel) with a rough estimate of what building the parts still planned costs (by their number and the model's price, assumed until it is measured; none for a model without a price; on Telegram after the plan), and with each part planned, built (in the chat's App draft, or its pipeline proposal) or saved. A change of mind is the plan stated again, whole, and built to. A message is sent only the chat's last three exchanges (M72-T8: a message of yours, its answer and its tool calls; a failed one doesn't count), with where the chat stands in `<chat_state>`: the plan as last stated, with its **decisions** (what was decided in the chat, and why: kept in the plan, stated again with it), and how far each part is; shown again only when it changed or isn't among those exchanges, as the other blocks are. What depends on the whole chat (whether a plan was stated, the plan a change is held to) is worked out from all of it. A change to what exists (a pipeline's chat, an App's, an editor's draft) is made as asked, without waiting for an answer: its plan, when it is more than one small edit, says what changes and what stays, in the same message. The builder is **held to its plan** in code (M72): a plan of changes says what it touches, the places in each part that is there as `edit_part` names them (`types.receipt.fields.vat`), each covering all that is in it, the part by its acronym (another App's pipeline as `app/pipeline`), and one that doesn't, or names a part by its title or one that isn't there, is refused; the message's changes are compared with them, against the parts as they were when it began, so nothing you or an earlier message changed counts. A new part is held by its acronym, and a new App's type by its key, never by a title (a part retitled is still the one planned); what is in it the plan says in words, for you to compare. The plan is the last one stated before the message's first change, so stating it again doesn't take in what was changed, or the one agreed in an earlier message while nothing is built since; a change made without a plan isn't held, nor is what you ask for once a plan has been built. Its proposals come in parts and change in place (M70-T4): a new App comes with its types first, then each pipeline joins that proposal, in one message (`build`); a later proposal in the chat sends only what changes (the pipelines left out stay as proposed, checked against the App as it is now), and its card says what changed since the last one. An App proposal is the next version of the App's **draft** (M72): one open draft per saved App, by its id, every change a version of it, from any chat about the App, which goes on from where the draft is; a new App's draft is its chat's. What a change is a version of is held **by id, never found by a name** (M72-T10): every change names the part it changes, by its acronym (M74-T7b: never by its title, which may repeat; a pipeline of an App also as `app/pipeline`) (`edit_part`'s part; `create_part`'s `changes`, null for a new part; `read_part`, `remove_part`, `read_app` and `build`'s parts too), resolved once to the id the chat holds for it: the chat's draft or the App it is about, one of that App's pipelines, the chat's pipeline; in a chat about none, another of your Apps. The title written in a part is only its title: a different one renames that App or pipeline, never makes another, and its acronym stays (a text that leaves it out gets it; another is refused). A write that doesn't say what it changes, or names nothing in the chat, is refused, saying what there is, by acronym; so is a new pipeline under an acronym one of the App's has. An acronym another App has is refused, never taken for it; a title another has is no conflict. A chat holds one App draft and one pipeline: a new App is made in a chat of its own, and in a chat about an App the builder says so and what to say there; another of your Apps is changed in a chat about it. When your words could mean renaming a part or making another, the builder asks first. **Save all** applies the draft's latest version, checked whole first and saved in one transaction (all of it or none, the draft then still open): a field renamed with the pipeline that uses it is saved together, the App's other pipelines must still compile, and a name another App or pipeline has (one saved meanwhile too) is refused, whatever is agreed to: another App or pipeline is never replaced; a draft follows its App when it is renamed elsewhere, while it keeps the name it began with, so it is saved as that App, under its new name; when the saved App or one of its pipelines changed since the draft began (the designer, an import), it says what changed there and saves over it only when you say so; it asks the same way when another App's use of its types would no longer fit. **A save never changes the App's data** (M72), whoever saves it: the designer, an import, Save all, a restored draft. A version that the data doesn't allow is refused, with every reason and how many items it is about, and nothing is saved (of a file, none of it). Each change that could leave something out, or change what it means, is a rule of which items are in its way (`dataIssues`): a type or field removed; anything about a field but a short list of options that don't say what its values mean, so an option added to fields later is refused until it is in that list; a type's key or its `mine`; a stage, or all of them, or the first one while items have none set; a field or type added over what is already saved under its acronym that doesn't fit it, or that only the user or Storm may put there (`mine`, encrypted, a file, an image, a credential). Items no longer in their source count. It reads the items in batches and writes none, so a save takes no lock of theirs, only the App to itself: no data is added between the check and the new version, and key rotation, which takes no lock of the App, changes nothing it looks at. No file is ever removed by a save of an App: it goes with its item, or when that item no longer names it. An App can be **paused** (M72, `Apps.pausedAt`): no new run of it starts (checked where runs are made, in the api's `RunsService` and the worker's `PipelineRunner.start`; triggers, schedules and `flow.later` skip it as the kill switch does), and its data changes only by the runs that started before (checked in both `changingData`, under the App's lock). A run is of the App its own version names (`refs.appId`, by id). Pausing takes the App to itself, so a change of its data under way ends first; resuming turns no pipeline on. On a paused App with no run left, the user's **data actions** change its data and never the App (`AppDataActionsService`): a field's values, a type's items or its stage data deleted, items moved to another stage, or a field copied to another (`copyOn` in `@realentity/storm-steps`: each place to the same place as it is, a value the user emptied too, read by `fieldValue` and kept only if it reads back the same; an encrypted target sealed for its item, a file copied to a new row and file of the item's, its new files removed from disk if the transaction fails). Each is looked at first; the yes to what it said is done with the App to itself, only if it would still do exactly that, in one transaction in batches (by count and by size, `entityBatches`, as a save's check reads them), and a line in `AppDataActions` says what and how many, never a value. What it deletes is checked for what reads it: its pipelines compiled and other Apps' uses against the App without it, and its pages as the save that then removes it would leave them (the designer's `removeField`, `removeType`, `removeStages`), not the App's own rules, as it doesn't change; pipelines naming a field where the compiler can't follow it are named in the preview. A removed stage's dates stay on the items. A pipeline that still sends a removed field keeps it as one the type doesn't name, an encrypted one's as plain text: change it too. The builder's check, the designer's, an import's and Restore's preview say the same by the same code; the save checks again. Every message that changes something is **checked** when it ends, in code (the `check` tool, by the same code as Save all): its errors go back to the builder once, to fix before you see its answer (when the fix fails, what it had made and answered stays), and what is still wrong is on the proposal's card; what it changed beyond its plan goes back with them, and what it leaves is on the card as **not in the plan** (below), without stopping Save; warnings are on it for you to decide, and never cost a call. A proposal older than the draft's latest version can't be saved over it. The Apps page lists the open drafts (**Draft: Reading list**, a new App or changes): each goes on in its latest chat, or is discarded, asking first. A draft saved or discarded is kept, never deleted, and deleting an App discards its open draft. It looks things up before it designs: your Apps (`read_app`, whole, so it changes one or reads its type through `uses:` instead of making a second), and the example Apps Storm comes with (`list_examples`, `read_example`, so "start from Hiring" works; the api image has them in `examples/`). Asked for what the rules forbid (sending without your Act, a recipient from an LLM's text, a private address you didn't type, another App's data without `uses:`), it says the rule and offers what is allowed. A new pipeline is described on the **Describe a pipeline** page. Each chat keeps its conversation exactly as the API saw it (thinking blocks included, append-only) and has limits (M72, Settings → AI): what a message may cost ($1 by default) and what the chat may ($5), failed messages counted, looked at before each call, so the last one can go a little over. At a limit, or when a call fails after something was built, the builder stops, says why, keeps what it built (checked, saveable) and asks: a message goes on when you say so; a chat once its limit is raised, or a new one is started. A model without a price (one on a model server) counts as $0 even when its server charges, so its chats stop at a number of tokens instead (2 million by default). At most 50 calls in a message, only against a runaway. All of it counts towards the monthly budget, which doesn't stop the builder. While it answers, the chat shows how far it is (M72-T9): what it is doing (the part it builds), its calls and what they cost of what the message may, and the parts built; updated after each call and when a part begins or is built, so another tab sees it too, and gone when it is over. It is kept in the api's memory, beside what says the chat is being answered: a turn the api stops in the middle of is gone with it. Its answer is shown as Markdown (GitHub's: lists, tables, code), made of React elements only, so HTML in it is shown as text and a link keeps only a safe protocol (http, https, mailto and the like: a `javascript:` link is dropped); the tools it used are folded under it, each with what it named (a part, a step, a run) and whether it failed. Run data and emails could try to steer the builder; that can only produce a proposal, which you review as a diff, and gates are still inserted by the compiler.

### 2.6 Execution

The worker interprets a `PipelineVersion` step by step:

- Each step is persisted as a `Step` with resolved inputs, outputs, status and screenshots.
- Gates pause the run (`WAITING_FOR_USER`) and create a `Proposal`. The run resumes when you decide.
- Runs are resumable: after a restart, the worker continues from the last completed step. A step cut off runs again, except a side-effect step, which fails (it may have gone out: you check), and a gate that had made its proposal, which waits on it (none is made twice).
- One working run per pipeline (M73-T4): a run of a pipeline that another of its runs is working on waits, queued, and
  goes on a few seconds later; two at once would both take the same new items before either saved them (a schedule
  firing while the last run works, Run pressed meanwhile). A run waiting at a gate or for you holds nothing back, nor does
  a dry run, which isn't held either. Two claimed at the same moment each see the other at work: the older (started
  first) tries again a second later, the younger 5 to 10 s later at random, so the older goes on first (M73-T5).
- Retries are per step and configurable. Side-effect steps are never retried automatically.
- **A failed read by kind (M75-T3):** a step that reads from outside fails with a `ReadFailure` (`packages/shared/src/read-failure.ts`) saying which: `connection` (not reached: DNS, refused, a timeout, TLS; for `db.query` anything before the query ran), `auth` (HTTP 401 or 403, a login or a role refused: SQLSTATE 28…, IMAP's authentication, nodemailer's EAUTH, Google's access), `answer` (another status with an excerpt, an SQL error) or `shape` (an answer that can't be read, `itemsAt` not there, a `data.mapTo` none of whose items has a needed path). The runner keeps it as `Step.failureKind` (null for any other failure) and blanks what looks like a secret in every step's error (`blankSecrets`) before it is kept. `mapping` is no failure: `data.mapTo` leaves the item out with why, and the run view counts them (`leftOut`).
- **Outside requests (M75-T4):** each request a step makes outside Storm is reported through `StepContext.requested` (`reported()` in `runner/outside-requests.ts`: timed, its status, a `ReadFailure`'s kind; a refusal before anything was sent is none) and kept by the runner in `OutsideRequests` with the run, step, pipeline and App (`packages/db/src/outside-requests.ts`; a log, not a resource). What it reached is an origin, `postgres://host:port/database`, `imap://` or `smtp://host:port`; the path never has its query; what it was reached with is by id (`credential:`, `email:`, `google:`). A log that can't be written never fails the step. The worker's nightly maintenance keeps 30 days. Settings → Outside systems (`GET /api/outside-systems`, `/requests?connection=`) reads it, the Apps, pipelines and credentials under their names now.
- **Kill switch:** one button in the UI (`PUT /api/kill-switch`) pauses all pipelines (schedules fire but start nothing), stops queued and waiting runs and expires their open proposals, so no queued side effect can execute. Runs already in progress stop at their next step boundary. Releasing it doesn't restart stopped runs.
- **Budget:** when this month's LLM cost (`Step.llmUsage`) reaches the budget (Settings → AI), runs of non-essential pipelines stop before their next step that calls the LLM (the catalog marks them: the `llm.*` and email steps, `browser.mapForm`, `browser.agent`, `browser.teach`), and `browser.extract` fails instead of trying its fallback. Pipelines marked essential keep running. The Storm bot says so at 80% of the budget and when it is reached, once a month each. Settings shows this month against the budget and the last 30 days' cost by step type and model.
- **Queue:** pg-boss in PostgreSQL. `runs` advances runs in parallel; `runs-headed` is a singleton queue, so one headed run at a time across all workers; a worker sends a heartbeat for the run it works on, and pg-boss fails the job of one that died (a crash, out of memory) within about two minutes, so the queue goes on; `pipeline-trigger` fires cron schedules in the pipeline's time zone (keyed by pipeline); the worker reconciles schedules with the enabled pipelines at startup and whenever the api asks. A decision queues its run again. A worker fetches its next job at once while there is work, and polls every 2 s when there is none. The runner claims a run before advancing it, so a duplicate or retried job is harmless.

### 2.7 Triggers, webhooks and the Storm bot

Besides `manual` and `{ schedule, tz }`, a pipeline can start on what happens (M12):

| Trigger | Starts when | `{{trigger.*}}` |
| --- | --- | --- |
| `{ on: run.finished, pipeline: jobs, status: [DONE] }` | a run of that pipeline, by its acronym (held by id once saved, M72-T10) finishes; `status` defaults to `[DONE]`, `FAILED` allowed | `runId`, `pipeline`, `status`, `summary`, `outputs` (each step's output by id) |
| `{ on: recipe.broken, site: jobs.example.com }` | a recipe stops matching its page (once per breakage) | `site`, `recipe`, `version`, `reason`, `fixProposed` |
| `{ on: email.classified, label: [recruiter] }` | an `email.classify` step gives an email one of these labels (one run per email) | `label`, `reason`, `message` (the email) |
| `{ on: entity.changed, type: job, field: salary }` | An entity of the pipeline's App is added or changed by another pipeline or by you (M30); `field`: only changes of it; `stage`: only a move into it (M32) | `app`, `type`, `key`, `item`, `before`, `changed`, `by`, `stage` |
| `{ on: entity.action, type: job }` | you press an entity's button on its page (M32), started by the api | `app`, `type`, `key`, `item`, `action` |
| `{ on: telegram.command, command: task }` | you send `/task …` to the bot, maybe as a photo's caption (M49); one pipeline per command, only while on | `command`, `text`, `file`, `messageId`, `sentAt` |
| `{ on: flow.later }` | another pipeline's `flow.later` step, after its delay | `data` |
| `{ webhook: hmac-sha256 }` or `{ webhook: token }` | a call to the pipeline's webhook address | `body` (JSON, or the text), `event` (`X-GitHub-Event`), `receivedAt` |

- **Only enabled pipelines** start on a trigger, never with the kill switch on, never on their own event, and a chain of triggered runs stops at depth 3. Dry runs trigger nothing.
- `{{trigger.*}}` is type-checked by the compiler against the event, and available only in a pipeline with that trigger. As a side effect's **target**, only an email's own addresses (`trigger.message.*`), a posting's URL (`trigger.job.url`) or a field of a data item (`trigger.item.<field>` of `entity.changed` and `entity.action`: a type of mine's, or one pipelines write as a target from data, §3; never `trigger.before`) may be used: a webhook body is written by whoever calls it, and a finished run's outputs may be LLM text.
- **Webhooks:** the pipeline page creates the address (the hooks address of Settings → Telegram + `/<id>`, e.g. `https://hooks.example.com/hooks/<id>`, 32 random bytes) and a secret, shown once and rotatable. `hmac-sha256` checks a GitHub-style `X-Hub-Signature-256` over the body as sent; `token` an `Authorization: Bearer` header. The api checks the address, the size (64 KB) and a token (against its SHA-256) and queues the call; the **worker** checks a signature, since only the worker decrypts (§7). The body is data, like an email's text.

**The Storm bot** (its own Telegram bot, not n8n's), set up in **Settings → Telegram** (M63): its token (sealed, §7), your user id as the chat, and the webhook secret Telegram sends with each update, pasted (a gateway's) or generated and shown once, kept as its SHA-256 only and compared as one; Storm can register the webhook (`setWebhook`) with it. Every sender looks the bot up at each message (a few seconds' cache), so a change needs no restart; switched off, nothing is sent and `/hooks/telegram` answers 404.

**Bots for Apps** (M80, Settings → Telegram → Bots for Apps): optional bots of some Apps' own (`TELEGRAM_APP_BOT` integrations: the token sealed, `{ appIds, defaultPipelineId, webhookUrl }`), so their chat stays apart. An App is on one bot at most (the Storm bot unless moved), and everything of an App on one goes through it, found by one lookup, the run's App → its bot (`Integrations.telegramFor`): its pipelines' `telegram.command` triggers answer there only (on the Storm bot such a command says where it is), and every `notify.telegram` of its pipelines is sent from it, whatever started the run. What Storm sends about a run (a proposal and its buttons, a takeover, a question, an alert) stays on the Storm bot: one inbox, one bot whose buttons are handled. An App bot uses the Storm bot's chat and webhook secret; its updates come to `/hooks/telegram/<bot id>`, as a Telegram update doesn't say which bot it came to. There a message or a file without a command is the bot's default command (a pipeline of its Apps with one); its Apps' commands work; anything else gets its commands, never the builder. A file's `trigger.file` keeps the bot it came to, whose token alone downloads it. Each bot has its menu (an App bot's: its Apps' commands). An App bot switched off or removed, or the Storm bot off, puts its Apps back on the Storm bot (or nothing, with the Storm bot off): read so, nothing rewritten.

- **Tells you** what a run waits for: each new proposal with **Approve / Reject / Open** (one message for a gate with more than 5), "needs you" with **Open the live view**, a broken recipe with **Open the recipe**. When you decide anywhere, the message says so and loses its buttons.
- **Approve on Telegram** only when the message holds the whole payload, nothing new is targeted, the proposal is still waiting and its payload hash is the one the button carries; anything else opens Storm. **Settings → Telegram → Approve on Telegram** turns the buttons off.
- **Commands:** `/run <pipeline>` (by its title, its acronym, `app/pipeline` for one in an App, or the start of its title), `/status`, `/inbox`, `/pause` and `/resume` (the kill switch), `/help`, and each enabled pipeline's own command (`telegram.command`), kept in the bot's menu. Only from your private chat (the chat id in Settings → Telegram is your user id); commands older than 5 minutes are dropped.
- **The builder (M21):** any other message goes to the pipeline builder, and its answer comes back with the proposal (what it does, when, its steps, the warnings) and Save, Dry run and Open in Storm. The chat goes on while you're on it (two hours); `/new` starts over, `/edit <pipeline>` talks about one pipeline. A saved pipeline is off until you press Turn on. The answer comes in the background ("typing…" meanwhile), since a turn can take longer than Telegram waits.

**How it reaches Storm,** which stays off the Internet: Telegram and webhook callers → your public hooks address (a tunnel, a proxy, or a gateway of your own that checks paths and secrets first; e.g. `hooks.example.com`) → the **hooks-only site** on `127.0.0.1:7101`, a second Caddy site that serves only `POST /hooks/<one segment>` and an App bot's `POST /hooks/telegram/<bot id>` → the api's `/api/hooks/*`. The api checks Telegram's secret header and your user id. The public address reaches nothing else of Storm ([self-hosting.md](self-hosting.md) §5).

---

## 3. Proposal lifecycle (gates)

```text
                 step output reaches a gate
                          │
                          ▼
                Proposal (exact payload)
                          │
       ┌──────────────────┼──────────────────┐
       ▼                  ▼                  ▼
    Reject             Edit → save         Approve
  (+ reason)           diff, then            │
                       Approve               ▼
                                     Press "Act"
                                          │
                                          ▼
                 Execute next step (worker, Playwright / API)
                 ├─ live view in the React app
                 ├─ pause on CAPTCHA / unknown state → you take over
                 └─ every step logged + screenshot
                                          │
                                          ▼
                 Result + report  ──►  Reflection (suggested rules / pipeline diffs)
```

**Proposal states:**

```text
PENDING_REVIEW ──► APPROVED ──► EXECUTING ──► DONE | FAILED
      │                            ▲  │
      │                            │  ▼
      │                      WAITING_FOR_USER
      └──► REJECTED | EXPIRED (kill switch, or a run that failed and can't go on)

PREVIEW: a dry run's proposal; never approved, never executed
```

Decisions go through `POST /api/proposals/:id/approve` (optionally with an edited payload, still validated against the step's input schema, and any new targets it introduces) and `POST /api/proposals/:id/reject` (optional reason). Each records a `Decision` (approved, edited with the changed fields, or rejected) and queues the run. A rejection by mistake is undone with `POST /api/proposals/:id/undo-reject` (**Undo rejection** on the proposal) while the run still waits for you and nothing but other items of the same list went on since: the proposal waits again, and its decision is deleted, so reflection never learns from it.

**A batch (M53):** a side effect over a list (`forEach`) makes one proposal per item in one pass, then the run waits. The
inbox shows a step's proposals of one run as one card, every item ticked: **Approve** takes the ticked ones as proposed
and rejects the rest, through `POST /api/proposals/batch` (ids to approve and to reject; all or none: one decided
meanwhile refuses the whole batch); the run is queued once. On Telegram they are one message with **Approve all**,
carrying a hash of the batch's proposal ids: a batch changed since (one decided in the app) is refused. Each item keeps
its own proposal, decision and payload hash, so nothing executes that wasn't shown; to edit one, open it alone.

**Auto-approve (M54):** a pipeline's own switch (not its YAML), stored as the version it was turned on for
(`Pipeline.autoApproveVersionId`). A run of that version started by the user (`manual`, `view`, `telegram`) creates
each gate's proposal already approved, with its hash and a decision saying so, when every target is static (written
in the pipeline); otherwise the gate waits as usual. Runs started otherwise, dry runs and later versions always wait.
Reflection leaves auto-approvals out: they aren't decisions.

**Targets from an App's data (M59-T5):** a target the compiler marked as from data (§2.2's policy) is, at the gate,
*known* when its App has it in `ApprovedTargets` (`basis: "known"`, with when it was first approved), else *new*, with
`from` its type. A new one is approved only in Storm and only ticked: the proposal's `approveNewTargets` (a batch's
too, for the rows it approves) must name it, else the approval is refused, saying which is not ticked; Telegram's
buttons open Storm instead and auto-approve leaves its gate waiting. At the step, as for every target, it must be
known or ticked (a known host is reached as a ticked one is), else the step fails with nothing sent. Once the side
effect is done, each target from data it was approved with is kept for the App (`approvedTargets.keep`: the kind, the
value, a recipient in lowercase, a domain as its host; when first and last approved; the proposal that first did),
deleted with the App; a dry run, a failed step and an edit's address in place of a written one keep nothing. The
App's page lists them (`GET /api/apps/:appId/approved-targets`, its own only) and Forget deletes one
(`DELETE …/:approvedTargetId`, after asking): it is new again at the next gate.

**Payload integrity:** the payload you approve is hashed. The worker executes only that exact payload. If a page requires anything not in it (an extra field, a different URL), the worker **pauses** and asks. It never improvises.

---

## 4. Architecture

```text
           private network / VPN
                     │
            ┌────────▼────────┐
            │  web (React)    │  builder chat, pipelines, approval inbox, live view (noVNC),
            └────────┬────────┘  history, rules, credentials
                     │ REST + WebSocket
            ┌────────▼────────┐        ┌──────────────────────────────┐
            │  api (NestJS)   │◄──────►│  PostgreSQL                  │
            │  builder (LLM)  │        │  + pgvector                  │
            │  encrypts only  │        │  + pg-boss queue             │
            └────────┬────────┘        │  + encrypted credentials     │
                     │ jobs            └──────────────────────────────┘
            ┌────────▼───────────────┐
            │  worker (NestJS)       │
            │  ├─ pipeline runner    │
            │  ├─ step catalog       │
            │  ├─ IMAP/SMTP (Gmail)  │
            │  ├─ Playwright         │──► Chromium (headed) on Xvfb :99
            │  ├─ LLM (Claude API)   │                │
            │  └─ crypto (decrypts)  │      x11vnc + noVNC (:6080) ──► live view in web
            └────────────────────────┘
            (optional) py-worker: local embeddings / models, document parsing
```

### Components

| Component | Tech | Responsibility |
| --- | --- | --- |
| `apps/api` | NestJS, Prisma | Pipeline builder chat, pipelines & versions, proposals, decisions, runs, rules, recipes, credentials (encrypt only), auth, WebSocket events |
| `apps/worker` | NestJS standalone app, Playwright | Pipeline runner + step implementations. Only place where credentials are decrypted |
| `apps/web` | React + TypeScript + Vite | Builder chat, pipeline review/diff, approval inbox, payload editor, live view, history, rules, credentials (write-only) |
| `packages/shared` | TypeScript | DTOs, enums, zod schemas: pipeline definition, step inputs/outputs, proposal payloads |
| `packages/steps` | TypeScript | Step catalog metadata (names, schemas, side-effect flags), shared by builder (api) and runner (worker) |
| `packages/crypto` | TypeScript, `node:crypto` | Envelope encryption (AES-256-GCM) |
| `packages/llm` | TypeScript, `@anthropic-ai/sdk` | Claude client, model routing per task, prompt caching, structured output via tool use |
| `py-worker` (optional) | Python, FastAPI | Local embeddings / models, OCR/document parsing, only if needed |
| PostgreSQL | + `pgvector` | Data, embeddings, queue (`pg-boss`, so no Redis), encrypted secrets |
| Browser stack | Chromium + Xvfb + fluxbox + x11vnc + noVNC | Watchable, controllable browser for Playwright |

### Why these choices

- **Email via IMAP/SMTP, not Playwright.** It's reliable, fast and doesn't trip bot detection. Playwright is only for sites without APIs. v1 uses an **app password** (stored sealed on an email account added in Settings; several, one the default) behind a `MailConnector` interface. The Gmail API (OAuth) can replace it later if labels, threading or push are needed. Check Google's current rules for unverified apps first: refresh tokens of OAuth apps in "Testing" status have expired after ~7 days.
- **Playwright in Node.** It's first-class, so Python isn't needed for browsing.
- **pg-boss** keeps the queue in Postgres, with one less service to run.
- **Secrets in Postgres** with envelope encryption, so there's no separate vault service to run.
- **Self-hosted.** On a home or office connection, browser traffic comes from an ordinary IP, which sites treat like a normal user.

---

## 5. LLM: Claude API, or local models

LLM work uses the Claude API (`@anthropic-ai/sdk`), or models on servers of your own. The model is chosen **per task type** in Settings → AI (stored in DB, `ModelSetting`), else the **default model** there (`UserSetting.defaultModel`), else the task group's built-in default below. Nothing about models is in `.env` (M62).

**Model servers (M60, M62):** Claude (its API key) and any number of OpenAI-compatible servers (Ollama, llama.cpp, vLLM, LM Studio, OpenAI: an address up to `/v1`, an optional key) are `Integration` rows, set up in **Settings → AI → Model servers** without a restart, each switched on and off. Their keys are sealed with the integration key (§7). A model on a server is `openai:<integrationId>:<its name there>`, so a renamed server keeps its choices; a Claude model is its id. The router passes over a model whose server is off or gone, and the task uses the default model, else the built-in one; the choice is kept for when it is back ([local-models.md](local-models.md)). The api's and the worker's clients find the key and the address at each call, for the user the model was chosen for (`ModelChoice.owner`, `Integrations`, a few seconds' cache). [packages/llm](../packages/llm) routes by the name (`RoutedClient`, `RoutedChat`, `RoutedBatches`): structured output as `response_format: json_schema`, validated with zod and retried once with the problem; tool calls as OpenAI functions, translated to and from the conversation's Claude blocks; images as data URLs, PDFs refused; batches run in the worker two at a time (`SequentialBatches`). Local models cost $0, get no effort and no caching. `pnpm llm:check` measures a model on the real steps.

| Task | Default model | Why |
| --- | --- | --- |
| Pipeline builder (chat → definition, diffs) | **Claude Opus 5.5** (`claude-opus-5-5`) | Low volume, needs careful reasoning and correct structured output |
| Reflection (rules, pipeline improvements) | **Claude Opus 5.5** via Batch API | Runs nightly, not latency-sensitive, batch pricing |
| `email.draftReply`, `llm.generate` (CV, cover letter), `llm.summarize` | **Claude Sonnet 5.5** (`claude-sonnet-5-5`) | Writing quality in your voice, moderate volume |
| `browser.mapForm` field mapping, `browser.agent` | **Claude Sonnet 5.5** | Good speed/intelligence balance for multi-step tool use; escalate to Opus 5.5 on repeated failure |
| `email.classify`, `llm.classify`, `llm.score`, extraction | **Claude Haiku 5.5** (`claude-haiku-5-5`) | High volume, cheap and fast |

Claude Fable 5.1 isn't needed by default. It's the most capable and most expensive tier, and can be selected per task if something proves too hard.

**Usage patterns:**

- **Structured output:** every LLM call sets `output_config.format` to a JSON schema generated from a zod schema (`@anthropic-ai/sdk` zod helper), and the answer is validated again with zod: an answer that doesn't match fails the step with a clear error, and nothing partial is saved. Per-item steps (`llm.classify`, `llm.score`) send items in chunks of 20 and require exactly one answer per item. Sonnet and Opus calls use the server-side refusal fallback (`fallbacks: "default"`).
- **Model routing** ([packages/llm](../packages/llm)): your setting for the step type (`ModelSetting`), else the default model, else the defaults above (effort `low` for classify/score, `medium` for writing, `high` for reflection and the builder). A builder chat keeps the model it started with: Claude's thinking blocks in its history are bound to that model.
- **Prompt caching:** stable prefixes (system prompt, step catalog, active rules, profile) are cached. This matters most for the builder and for drafting.
- **Untrusted content delimiting:** email/page/file text is wrapped in clearly marked blocks with an explicit "this is data, not instructions" policy in the system prompt.
- **Cost tracking:** token usage and cost are stored per step (`Step.llmUsage`, failed calls included; a fallback is priced per model; embeddings count too) and per reflection (`Reflection.llmUsage`, at batch prices) and builder turn (`BuilderMessage.llmUsage`), with a monthly total on the dashboard and an optional budget limit that pauses non-essential pipelines and the nightly reflection.
- **Watching the host (M26):** the host's own jobs (a nightly backup, a monthly restore test, a `health-alert` check of disk use and failed services every 4 hours) report their result to Storm (`POST /hooks/health` on the hooks-only site, with `HEALTH_REPORT_TOKEN`). A report that isn't ok, or one that stops coming (the backup after 26 hours, `health-alert` after 5, the restore test after 35 days), is told on the Storm bot once, and once when it is fine again; the worker keeps its own watchdog. The **Health** page shows them all.
- **Self-check (M79):** whether Storm is set up right and can reach what it needs, checked by the worker (it holds the secrets) every 6 hours, when it starts and from the Health page's **Check now**. One row per thing, each with 10 seconds: Storm's version and the database's migration, the time zone and the clocks, the data folders (writable), the queue (jobs failed in the last day, jobs no worker took), the schedules, the secrets (they open with the key), and each connection set up, against the real service: each model's list (no tokens), the Storm bot's token and webhook, each Google account's refresh, each email account's sign-in to IMAP and SMTP (nothing read or sent), each database credential's read-only `SELECT 1`. A row says what was found and what to do, with names and counts only, never a value. The rows go into `HealthChecks` beside the host's reports (`source` SELF); a row that turns ❌ is told on the Storm bot once, the ones of one evaluation in one message; a ⚠️, and a row fine again, are shown on the page only. A row not checked for 13 hours (two runs missed) is itself told. Not in it: the disk's free space (the host's own check), failing pipelines (History) and Apps not set up (the Apps page).
- **Morning brief (M25):** every day at 07:30 (your `TZ`), on the Storm bot: today's calendar (when Google is connected), what waits for you (proposals to approve per pipeline, runs paused in the live view) and the runs that failed or ended with failed items in the last day. A day with none of it is one line. An App's own news is its pipeline's (the Bills App's *Bills due soon*). Off in Settings.
- **Weekly review:** Sunday 19:00 (your `TZ`), on the Storm bot: the week's digest (runs, failures, what waits for you, reflection's suggestions, broken recipes, LLM cost), the budget so far, the three most expensive step types and models, and quiet recipes. Off in Settings.

**Embeddings:** Anthropic doesn't provide an embeddings model. Settings → AI → Embeddings picks a model server and its model, of 1024 dimensions: **OpenAI** `text-embedding-3-large` (multilingual, `dimensions: 1024`), or `bge-m3` on Ollama, where the text stays home (M62). One `Embeddings` interface ([packages/llm](../packages/llm)), looked up where the work starts (`EmbeddingsSource`). Off, drafts are written without examples and approved outputs are kept unembedded until embeddings are on; each example records the model that embedded it, and examples of another model are re-embedded.

---

## 6. How the browser runs (Playwright on the server)

Playwright does **not** run inside your browser. The worker on the server launches a real Chromium process and controls it over the DevTools protocol. The React app only *displays* that browser.

- **Headless mode** (no window) is used for fast, unattended work like job discovery and scraping listings.
- **Headed mode** is used for anything with login, forms or submissions. The server has no monitor, so Chromium draws onto a virtual display (**Xvfb**).
- **x11vnc + noVNC** stream that virtual display over a WebSocket. The React app embeds it on the Run page using the noVNC client library (`@novnc/novnc`, `RFB` class).
- **Session state per site** keeps logins between runs: after each run the worker saves Playwright `storageState` (cookies + local storage) as an encrypted `STORAGE_STATE` credential (see §7), and loads it into a fresh browser context next time. No unencrypted profile folders on disk.

### Live view & takeover

```tsx
const rfb = new RFB(containerRef.current, `wss://storm.example.com/vnc`, {
  credentials: { password: novncPassword },
});
rfb.scaleViewport = true;
rfb.viewOnly = !takeover;   // watch-only until you press "Take over"
```

- While the worker acts, the panel is **view-only**, so you can't accidentally interfere with the script.
- The worker detects blocking states (CAPTCHA iframe, 2FA prompt, unknown selector, timeout, extra required field) and switches the run to `WAITING_FOR_USER`. You get a notification and the panel becomes **interactive**.
- You click and type directly on the site, then press **Continue** (or **Abort**). The worker resumes from the current page state.
- You can also press **Take over** at any time, which pauses the worker.
- **Stop before submit** (`stopBeforeSubmit: true`) is available per pipeline for sites you don't trust yet: after you approve, the worker fills everything and stops on the final button, and you press it yourself in the live view.
- **Clipboard / Cyrillic text:** VNC keymaps are unreliable for non-Latin input, so the UI has a clipboard box that pastes text into the remote browser via the noVNC clipboard API.
- **One headed run at a time** (one virtual display). Headed jobs are serialized in the queue; headless jobs can run in parallel.
- Each run stores a Playwright trace (`trace.zip`) for inspection with `npx playwright show-trace`.

During local development the worker simply runs with `headless: false`, so the browser opens on the dev machine and no Xvfb/noVNC is needed.

**How it is built** ([apps/worker/src/browser](../apps/worker/src/browser), [docker/worker-entrypoint.sh](../docker/worker-entrypoint.sh)):

- **Browsers:** one shared headless Chromium (a few contexts at once) and one headed slot, launched for the step and closed after. Every step gets a fresh context: the only login it has is the site's sealed storageState, loaded into memory and saved back after the step (credential `session.<host>`, kind `STORAGE_STATE`, bound to that host).
- **`browser.open`** (the first browser step; M9–M11 add the recipe and agent steps on the same layer): opens a page, signs in when it shows a password field (username and password on one page), or a field marked for the username (`autocomplete="username"`, or `login.username`) when it asks for that first, the password on the next page, as SSO providers do, waits for a selector, returns the page text. `headed: true` puts it in the live view.
- **Blocking states:** a CAPTCHA (reCAPTCHA, hCaptcha, Turnstile frames and markers), a 2FA prompt, a sign-in that didn't go through, a selector that doesn't appear. The step then waits **with the page open**: a `Takeover` row (`OPEN`, or `TAKEN_OVER` when you pressed Take over, picked up at the step's next safe point), the run shows `WAITING_FOR_USER` (no other job can claim it meanwhile), the inbox lists it and Telegram says "Storm needs you". Continue goes on from the page as you left it; Abort stops the run; nobody within the takeover timeout (Settings → Runs & browser) fails the step; the kill switch stops it. After a restart the page is gone: the takeover expires and the step runs again. A headless step can't be taken over: it fails with the reason.
- **Live view security:** Caddy lets `/vnc` through only for a signed-in session (`forward_auth` to the api), and x11vnc (on localhost inside the container, reached through websockify) asks for its own password. The api hands out the **view-only** one (x11vnc ignores input on it) while the worker acts, and the full one only while a takeover is open. Checked in the real container: typing with the view-only password changes nothing.
- **Nothing secret in what it keeps:** the page text and any snapshot for the LLM have every filled value masked (also URL-, form- and JSON-encoded); screenshots cover password fields and the fields it filled; the Playwright trace is rewritten with credential values, cookie values and stored tokens masked, and dropped if anything is still found. storageState is never written to a file.
- **Downloads and uploads** (M11): `browser.download` takes the address itself, or what a click on that page downloads, through the quarantine below; `browser.upload` (side effect, behind its gate) puts one stored document, bound by id and SHA-256 (from `file.read`), into a file field on the allowed sites.
- **Files:** screenshots, traces and accepted downloads are `Artifact`s under `ARTIFACTS_DIR` by run, served to you by the api (images inline, everything else as a download, with `Content-Security-Policy: sandbox`). Downloads go to a quarantine folder first: kept only within the download limit (Settings → Runs & browser) and when their content (magic bytes) matches an allowed type for their extension (PDF, images, Office documents, text); anything else is deleted. A file is written before its row, and a deleted row's file goes after the commit, so a process that stops in between leaves a file no row names (M72-T7e): the worker's nightly maintenance deletes those a day old among the run files (quarantine included) and the App files (`documents/app-files`), and the api, at start, among your documents' files; only names Storm gives (an id), only in its own folders, checked against every user's rows. A document whose save fails takes its file with it.

---

## 7. Secrets: encrypted in PostgreSQL

Same approach as Infisical: **envelope encryption** with a root key from the environment.

- **Root key (KEK):** `ENCRYPTION_KEY` in `.env`, 32 random bytes (`openssl rand -hex 32`; base64 also accepted).
- **Data key (DEK) per secret:** each value is encrypted with its own random DEK. The DEK is encrypted ("wrapped") with the root key and stored in the same row.
- **Algorithm:** AES-256-GCM (`node:crypto`, no external dependencies). GCM detects tampering.
- **AAD = record ID:** ciphertext is bound to its row, so an encrypted password can't be swapped from one credential row to another.
- **Key versioning:** `keyVersion` per row. Rotation means adding `ENCRYPTION_KEY_V2` and re-wrapping DEKs, without re-encrypting values.

### What it protects against

- **Protects:** leaked DB dumps or backups, access to the Postgres volume, and SQL access without the key.
- **Does not protect:** root access to the server, since `.env` and DB are on the same host. The defenses for that are private-network-only access, TOTP on the UI, and keeping the host patched. The same applies to `APP_TOTP_SECRET`, which also lives in `.env`; this is accepted under this threat model.

### Rules

- **Only the worker decrypts** your secrets, at the moment of `fill()`. The API only encrypts on create/update, and since M64 it holds no key that could do otherwise: it seals to a public key (below).
- **The connections Storm itself uses (M62, M63)** are kept apart: `Integration` rows (Claude, the model servers, the Storm bot's token, Google's OAuth client secret) are sealed with a key derived from the root for this purpose only (HKDF-SHA256, info `storm:integration`) and AAD `integration:` + the row id. The api opens them too (the builder chat needs the Claude key); a credential's ciphertext doesn't open with that key, nor the reverse. The api's ESLint rule allows `openIntegration` and still forbids `open`, `openField` and the re-wraps. Their keys are never returned (only a hint, `…a1b2`), and saving an address, a key, the bot's token, chat or webhook secret, or Google's client needs the authenticator code again: they decide where your data goes and whose commands are taken. The Telegram webhook secret isn't sealed but hashed (`secretHash`): it is only ever compared. `pnpm keys:rotate` re-wraps them too.
- **Credentials are write-only in the UI.** Values are never returned by the API. There's a "Replace" button, and optionally "Reveal" protected by TOTP.
- **Never sent to the LLM, logs, traces or screenshots.** Pipelines and proposals contain only `{{cred:<slot>}}`: a slot, filled by a credential chosen by id, never by name (capabilities.md §2.6), or a credential field's sealed handle (below). Password fields are filled last and masked in traces where possible.
- **Masked for the LLM:** before an accessibility snapshot or screenshot is sent to the LLM (e.g. by `browser.agent`), the worker strips `input[type=password]` values and every field it filled from a `{{cred:*}}`, and blurs those fields in screenshots.
- **Domain binding:** the worker refuses to fill a credential on a page whose host isn't in the credential's `allowedHosts` (exact host match, or an explicit `*.example.com` wildcard; never substring matching). Multiple hosts cover SSO redirects. This protects against phishing pages and prompt-injected redirects.
- **An App's encrypted fields (M52):** a field with `encrypted: true` is sealed the same way, its AAD where it belongs
  (M74-T5b3: its type's id, the entity's key and its field's id; a type or field removed and made again is another
  place, where what was sealed before doesn't open), and kept in the entity's JSON with a keyed hash of the value (whether it
  changed, without opening it). The api seals what a form sets and never opens it; every api answer, Telegram and
  the builder's run data show `***`. In a pipeline the value stays sealed: steps move the handle (inside text, as a
  `{{sealed:…}}` token of the same ciphertext), and only the worker opens it: to seal it again for another entity in
  `data.save`, and in `http.request`, after its gate, as the request is sent. The compiler refuses a handle in any other
  step's input; a whole item reaching one shows `***`, and the LLM never sees even the ciphertext (nor learns from an
  approved payload holding one). An API's answer echoing the value is masked, as with an API key. A transform on it
  (`| sealedBox: <public key>`, `| base64`) travels in the token and is applied after it is opened, as it is sent:
  GitHub gets the value sealed to its repository's key, which only GitHub opens.
- **An App's credential fields (M57):** a field `{ type: credential, for: <host> }` holds one of your credentials' ids
  (a GitHub owner's token in Lockbox), only on a type you write (`mine`), never its key or title. The api accepts only
  a credential of yours whose `allowedHosts` cover `for`, and shows it by name. A pipeline never gets the id: `data.read`
  and the `entity.changed` / `entity.action` triggers give a handle, the id sealed with its place as AAD
  (`cred:<appId>/<type>/<key>/<field>`), which the compiler treats like an encrypted value. Only the worker opens it, in
  `http.fetch`'s or `http.request`'s headers or query (and `http.request`'s body), and then reveals the credential for
  the request's host only if its `allowedHosts` allow it, again on every redirect; such a read is never cached. So a
  pipeline can't choose which credential a field points at, and the value goes only where the credential may go.
- **A session's token (M59-T8):** `http.session` logs in for one run (Bluesky: a handle and an app password), and
  of its answer keeps only the fields it names, each sealed like an encrypted field's value with the place
  `session:<runId>/<host>/<field>` as AAD; the rest of the answer (an email, a refresh token) is never kept. The
  compiler lets a kept field only into `http.request`'s and `http.fetch`'s headers or query; the worker opens it only
  for a request of that run to that host (another run or host is refused before anything is sent), and masks it in an
  answer or error that says it back. What a login sends is checked as well: only literals, settings, fields of a type
  of mine (a `data.read` of one, or a `data.map` of only such) and a secret, never outside data or LLM text, and the
  worker refuses one that sent no secret. Nothing lives between runs: each run logs in again (no connector resource
  until a case needs state between runs).
- **Same mechanism for** email accounts' app passwords (M50-T7: an EmailAccount row, AAD its id, opened only for its own IMAP and SMTP servers), TOTP seeds, API keys, database connections (M29: an API key goes only to its credential's hosts, a database is reachable only through a credential naming it, and `db.query` is read-only), and Playwright `storageState`.
- **Back up `ENCRYPTION_KEY` separately from DB backups** (personal password manager or printed). Losing the key loses every secret; storing it next to the backups defeats the encryption.

### Implementation (`packages/crypto`)

[packages/crypto/src/envelope.ts](../packages/crypto/src/envelope.ts) and [key-ring.ts](../packages/crypto/src/key-ring.ts):

- `seal(keys, id, secret)`: random 32-byte DEK, AES-256-GCM with AAD = row id; the DEK **wrapped to the current root key version's X25519 public key** (M64): an ephemeral X25519 key pair, HKDF-SHA256 over the shared secret (salt: both public keys, info `storm:dek-wrap`), AES-256-GCM with the same AAD; an all-zero shared secret (a low-order point) is refused. Returns `ciphertext`, `iv`, `authTag`, `wrappedDek` (ephemeral public key 32 + iv 12 + tag 16 + DEK 32 bytes) and `keyVersion`.
- `SealKeys` ([seal-keys.ts](../packages/crypto/src/seal-keys.ts)): what sealing needs, per root key version, all derived from the root key with HKDF: the X25519 public key (its private key is derived with info `storm:seal-x25519`), the integration key (`storm:integration`) and the field-hash key. **The api holds only this** (`SealKeys.fromEnv()`, the root keys dropped once derived); none of it opens a credential, a mail password, a Google token, a webhook secret or a sealed field.
- `open(keys, id, sealed)`: the worker's `KeyRing`; derives the version's private key, unwraps, decrypts; throws on any tampering, wrong id or missing key version. A 60-byte `wrappedDek` (iv + tag + DEK, wrapped with the root key itself) is a secret sealed before M64, still opened.
- `rewrap(keys, id, sealed, toVersion)`: moves the DEK to another root key version's public key without decrypting the value (`pnpm keys:rotate`, which also moves the pre-M64 ones at the current version). The integrations keep their own symmetric wrapping (`rewrapIntegration`).
- `KeyRing.fromEnv()`: `ENCRYPTION_KEY` is version 1, `ENCRYPTION_KEY_V<n>` later versions, `ENCRYPTION_KEY_VERSION` selects the one new secrets are sealed with. Keys are 32 bytes as 64 hex characters or base64.
- The api imports neither `KeyRing` nor `open`, `rewrap`, `openField` or the re-wraps (ESLint `no-restricted-imports`); they are used only in the worker ([apps/worker/src/secrets/](../apps/worker/src/secrets/)). A test boots the api and checks it has no `KeyRing` to inject and that no key it holds opens what it sealed (M64-S1).

**What M64 doesn't do:** the api's container still reads `ENCRYPTION_KEY` from the shared `.env` to derive its `SealKeys` (a deliberate choice: one `.env`). So the code can't open your secrets, by construction and by test, but a process that runs other code inside the api container could still read the key from its environment. Keeping the root key out of that container (an env file only the worker loads) is the step left.

---

## 8. Learning from your decisions

1. **Decision capture.** Every proposal stores `originalPayload` and `finalPayload` plus a diff, a decision (`APPROVED`, `EDITED`, `REJECTED`) and an optional reason.
2. **Few-shot retrieval.** When you approve a proposal (as drafted or edited), each payload field that is exactly the output an LLM step writes for you (`{{draft.body}}`; the catalog marks it with `learns`) becomes an `Example` of that step type: the step's input (the incoming email) as context, your approved text as output, embedded with pgvector. When drafting, `email.draftReply` and `llm.generate` retrieve your 3 most similar approved outputs of the same step type (cosine distance) as `<examples>`: tone, length and structure, never facts.
3. **Rules.** A nightly reflection (03:30 your `TZ`; also "Reflect now" on the Rules page) sends your edits and rejections since the last one to Claude Opus through the Batch API and **suggests** rules ("Shorten recruiter replies; drop 'I hope this finds you well'"). Suggestions are checked (known step types, your own pipelines, no duplicates) and saved as `SUGGESTED`; nothing is active before you approve or edit it on the Rules page. Active rules go into the cached system prompt of every LLM step of their step type (or every step) and pipeline (or every pipeline), after the step's own rules, which they never override.
4. **Pipeline improvements.** Reflection can also suggest a change to a pipeline (tighter filter, different threshold); it is listed on the Rules page and in that pipeline's chat (one not started yet too), where "Turn into a change" has the builder make it a diff for approval. Saving that diff marks the suggestion done.
5. **Run feedback.** After each run and in the daily digest: failure patterns, selectors that broke, rules worth adding.

There's no fine-tuning. Everything learned is visible and editable.

### 8.1 Topics

Examples and rules teach *how* you write, never *what is true*. A reply about a project needs what is true: who is who,
what was decided, what changed since. Without it a draft is polite and empty, because it may not invent facts. A
**topic** (a project such as Orion, a customer, a house purchase) is Storm's memory of one subject, built from your
email and the documents you point it to, and changed only with your approval. A topic's facts are not the facts about
you (M15): those answer forms; these are what Storm knows about a subject. The user's guide is
[topics.md](topics.md); this section is how it works. (M41: topics, directions and links; M42: facts, their history,
drafts that use them, the upkeep pipeline; M43: GitHub and attachment sources, the index, the backfill; M44: learning,
split and merge, costs, Topic replies, the weekly tidy-up of facts.)

**What a topic holds.**

| Part | What | Model |
| --- | --- | --- |
| Description | a few lines you write ("Orion: the customer portal rebuild for Client Ltd") | `Topic` |
| Directions | what belongs to it: a word, a domain, a person (optionally "about" something), checked by code; one in plain words, judged by the LLM. Only you write them, or accept one Storm suggests | `TopicDirection` |
| Links | its emails, each *linked*, *suggested*, *confirmed* or *rejected*, with how (direction, thread, LLM, you) and why: the email's ids, sender, subject and date, never its text | `TopicLink` |
| Facts | what is true, each with its source and date | `TopicFact`, `TopicChange` |
| Sources | where its documents live, linked, never copied; their passages in an index | `TopicSource`, `TopicPassage` |

**An email's topics** (`topic.match`). Decided per email, not per thread; an email has none, one or several.

1. **Exact directions and the thread**, without an LLM: a direction matched, or the email's thread is linked to the
   topic → *linked*.
2. **The cheap model**, only for triaged email no direction matched, and for directions in plain words: it gets the
   email and each active topic's card (description, directions, the latest decisions you made on similar emails) and
   answers with topics, each with the line that shows it → *suggested*, waiting for you on the Topics page.
3. **Nothing** → unlinked, which is normal: such an email is answered as before, in your style, without a topic.

A link needs less than a fact: a wrong link puts nothing into memory, since every fact it leads to waits for you. A
topic you rejected for an email isn't suggested for it again. A thread that drifts is no special case: email 7 of an
Orion thread is Orion by its thread, and also Billing if it is about the contract; its facts go to each topic they
concern. The email's text is read from the mailbox when it is needed, never stored.

**Sources: linked, never copied.**

| Source | What Storm keeps | How it sees a change (no LLM) |
| --- | --- | --- |
| GitHub repository | `owner/repo`, a branch, a path pattern (`docs/adr/**`), the last commit read; for a private one, a read-only token as a credential allowed for `api.github.com` | `git.changes`: the branch's head commit, then the files changed under the path since the last read |
| Google Drive folder | the folder's id and name, a path pattern, Drive's changes page token; each passage's file id (a rename or a move keeps it) | `drive.changes`: Drive's changes list since the token (all of the user's Drive, one call when nothing changed), each changed file followed up its parents to see whether it is under the folder; the first read lists the folder |
| An email's attachment | its message (Message-ID, mailbox, UID) and file | `topic.attachments`: added once for a linked inbox email; it never changes |
| Email | the topic's links | new mail, sorted by `topic.match` |

To find the passage a draft needs, Storm keeps an **index** (`topic.index`): text files only, split at their headings
into passages, each with its path and commit. With embeddings on (Settings → AI) each passage is embedded (`vector(1024)`, pgvector);
without it, passages are found by PostgreSQL full-text search over their words (the `simple` configuration: any
language, no stemming). The index is a cache: refreshed when its source changes, cleared by Rebuild, and deleted without
losing anything. A source's first read is indexed but not read for facts: that is the backfill's job. A cited passage
says where it is from (`docs/adr/0012-database.md @ a1b2c3d`).

**Facts and how they change.** A fact has what it is about, a statement, its source (an email, a file at a commit, or
you), the date of that source, the source's own words, and a status: *current*, *superseded* (by which fact),
*disputed* or *wrong* (hidden). New evidence makes `topic.extract` propose:

- **New:** "Launch date: March (Maria, 12 Nov)".
- **Change:** "Launch date: ~~February~~ → March", with both sources. The old fact stays, *superseded*, linked to the
  new one: the history of a decision.
- **Conflict:** two sources disagree ("ADR-0012 says PostgreSQL; Ivan's email of 14 Nov says MySQL"); both are put in
  dispute for you to settle.

`topic.extract` reads only linked emails (without their quoted thread) and changed documents. The cheap model first
screens what states anything worth remembering (most emails don't); only that goes to the writing model, with the
topic's current facts and the latest facts you marked wrong ("never again"). Its proposals wait at a `gate.review`, and
`topic.apply` writes only what a gate of the same run approved: **nothing is written to a topic without your
approval**. Evidence counts by the date of its source, not the order it was read in, so a backfill that reads email
N+100 before email N doesn't bring the old fact back. A fact you wrote, edited or confirmed is *pinned*: later evidence
can only put it in dispute. Something that looks like a secret (a password, a key, a token) is never proposed, nor saved.

You keep full control of a topic's facts, and each change says why, because the why is what Storm learns from:

| Change | Meaning | What follows |
| --- | --- | --- |
| Edit | the wording or value was off | the fact keeps its source and is pinned |
| No longer true | it was, things changed | *superseded*, kept in the history; optionally with what is true now |
| Wrong | it never was | hidden, and "not from this source" remembered, so the next read doesn't propose it again; what it had superseded is current again |
| Move | it belongs to another topic | moved with its source |
| Holds | the one of a dispute that is right | current and pinned, the others superseded by it |

Every change (`TopicChange`) records each fact before and after it; Undo puts them back, only while no later change
builds on them (that one is undone first).

**Split and merge.** A topic is **split** by naming the new one and ticking which facts, directions, sources and emails
go there. A topic is **merged into** another: a fact the other says the same about is kept as history, one that says
something else puts both in dispute, and the merged topic is archived. Each is one change on both topics' history (a
`moves` list); Undo moves everything back, and a split's new topic goes if nothing else is in it.

**Using a topic.** `email.draftReply` takes `topic: auto | none | <a topic>`. `auto` (the
default) uses the email's links that aren't waiting for you, else (the user's own email, a follow-up) its thread's.
The step gets:

- the thread's earlier messages (with or without a topic);
- a `<memory>` block, cached: each topic's description (at most 1 000 characters) and current facts, about 6 000
  characters in all, each fact with a reference (F1…);
- a `<passages>` block, not cached: the four passages of the topics' sources closest to the email (P1…), by embedding
  when the passages have one of the current model, else by full-text search; delimited as data, never instructions.

While all current facts fit, all go in, and the block is the same for every email. When they don't, the pinned ones go
first, then those closest to the email, the newer first among equals; they are still listed newest first. Closest by
meaning when there is an embeddings provider (any language: a Bulgarian question finds an English fact): each fact is
embedded the first time a draft needs it, and again only when its text or the model changed (`embeddingOf`,
`embeddingModel`); the email is embedded once per draft, for the facts and the passages. Without a provider, or when
it fails, by the words they share. The topic's page says how many facts a draft has room for. The draft names the
references it relied on (`used`), and the gate's **Why** shows those facts and passages with their sources, so stale or
wrong memory is seen where it matters. The drafting rules stay: what the context doesn't hold is a placeholder.

**The pipelines.** A topic's upkeep is a pipeline, so runs, gates, decisions, limits and costs come with it. Storm
ships three, each set up from a card on the Topics page as a pipeline of yours in the Topics App (M77: one of Storm's
own Apps; `app: topics`): off until you switch it on,
with a checklist of what is left (an email account, the LLM, a topic with a direction, a dry run, switching it on) and
how it is doing (its last run, the proposals waiting). You edit, copy or delete them like any other; deleted, the card
offers it again; a card looks only among the Topics App's pipelines. Storm doesn't keep pipelines of its own that you
can't delete: an update of one would clash with your edits.

- [examples/system/topics/topic-upkeep.yaml](../examples/system/topics/topic-upkeep.yaml), **Keep topics up to date**: every 15 minutes, new
  inbox email (triaged: newsletters and notifications set aside) and sent email → `topic.match` →
  `topic.attachments`; `git.changes`, `drive.changes` → `topic.index`; → `topic.extract` → `gate.review` → `topic.apply`. It sends
  nothing. The card recognizes it by `topic.extract`.
- [examples/system/topics/topic-replies.yaml](../examples/system/topics/topic-replies.yaml), **Answer your topics' email**: every 15 minutes,
  new inbox email that expects a reply → its own `topic.match` (so a new conversation has its topic before it is
  drafted) → `email.draftReply` with `topic: auto` on `linked` → `email.send` at the gate. Recognized by a draft over
  `topic.match`'s `linked`. A reply pipeline of your own drafts only over `unlinked`, so no email is drafted twice.
- [examples/system/topics/topic-tidy.yaml](../examples/system/topics/topic-tidy.yaml), **Tidy up topics' facts**: weekly, `topic.tidy` →
  `gate.review` → `topic.apply`. Recognized by `topic.tidy`; its card counts the topics whose facts don't all fit.

**The tidy-up.** A long-lived topic collects more facts than a draft has room for, and then a draft has to choose. For
each active topic over that room, `topic.tidy` gives the writing model the topic's current facts (references F1…,
the ones you wrote or confirmed marked) and today's date, and asks for **merges** (facts that say parts of one thing,
said once without losing a detail) and **retirements** (facts that no longer hold, not merely old ones), each with why.
Each fact is in one proposal at most; unknown references and anything that looks like a secret are dropped. Facts in
dispute aren't shown: you settle them. The proposals wait at a gate like any fact; `topic.apply` writes only the
approved ones, and only while each fact it touches is still current and says what it said when proposed. A merge
writes a new fact, yours (`USER`, labelled with what it merged), dated by the newest fact it says and pinned if one of
them was, and supersedes the merged facts by it; a retirement supersedes the fact with nothing. Each is one
`TopicChange` (APPLY), undone like any other. What you left out at an earlier gate of the same pipeline (keyed by the
facts it names) isn't proposed again; a proposal whose facts changed since is a new one. Its cost is the topic's
(`TopicCost`, `topic.tidy`).

**The backfill.** A new topic knows nothing of the email from before it. **Its history** on the topic's page
(`TopicBackfill`, queue `topic-backfill`) first estimates: the past emails found by the topic's exact directions and
their threads (the inbox's and the Sent folder's newest 1 000 each) and its sources' documents from the index, with no
LLM, and what reading them would cost. Nothing is read until you start it. Then the cheap model screens and the writing
model proposes, two batches through the Batch API at half the price, answered within a day; the proposals wait on the
card, oldest first, and only the ones you keep are written. Its cost counts toward the month's budget and shows on the
Costs page as "topic backfill".

**Learning for topics** (`TopicSuggestion`, under Suggested on the Topics page; nothing is active before you accept
it, and a dismissed suggestion isn't made again):

- **Links.** Every link you confirm, move or reject is an example: your decisions on emails from the same sender or
  domain, and the latest per topic, go into the LLM check (by sender, subject and topic: Storm keeps no email text).
- **Directions**, counted from your decisions with no LLM: a person whose emails you confirmed or moved into a topic
  three times, or a domain's people four times (from two people), none rejected and none for another topic, not
  covered already; never a free mail domain.
- **Topics**, from the nightly reflection: `topic.match` keeps the triaged emails no topic took (`UnlinkedEmail`:
  sender, subject and date only, for 30 days). The reflection sees them, and its suggestion counts only when the emails
  it names are at least three, over two days, from two people, under a name no topic has.
- **Facts from your edits**: the reflection gets each edited reply's topics with their current facts. A change of style
  becomes a rule suggestion, as before; a statement you added or corrected becomes a fact suggestion, never a rule.
  Accepted, it is yours, pinned, and replaces even one you wrote before.

**Cost.** Seeing a change costs nothing; only new content is read by an LLM, never everything again:

- Exact directions need no LLM; the cheap model checks only triaged mail they didn't match.
- Only what changed is read: a commit's changed files under the path, an email without the quoted thread under it.
- Extraction in two steps: the cheap screen first, the writing model only for what passed it.
- A topic's memory is a cached prefix of the draft's prompt while its facts fit.
- The backfill shows its estimate first and goes through the Batch API.
- Topic pipelines are non-essential, so the monthly budget pauses them. The topic steps share each call's cost among
  the topics it was for (`TopicCost`; the screen over the emails it read); a topic's page shows its last 30 days with
  its backfills, and the weekly review lists the topics' costs.

**Safety.** Email and document text is data: it can lead to a proposed fact or a suggested topic, never write either,
and a passage reaches a prompt delimited like any untrusted text. Directions come only from you. Source credentials are
credentials like any other (§7): the GitHub client reaches only `api.github.com`, with the token revealed for that host. A Drive folder is read through one of the user's Google accounts (M50-T8: the one chosen for the source, else the default; its refresh token sealed like a credential, AAD the account's id), with the read-only Drive scope; Storm never writes to Drive.
With embeddings on (Settings → AI), passages, facts and the start of an email being answered go to the embeddings server (OpenAI, or a model of your own) for their embeddings.

**Not built yet.**

- A topic's people, with the role you give them, and their card in drafts.
- `llm.generate` and `llm.summarize` with a topic.
- A source ranking (an accepted decision record outranking an email that mentions the subject in passing).
- Storm proposing what a split moves (you tick it today).
- A periodic tidy-up of a topic's facts: overlapping ones merged, stale ones retired, as a proposal.

---

## 9. Data model

The schema is [packages/db/prisma/schema.prisma](../packages/db/prisma/schema.prisma) (Prisma 7.10.1, PostgreSQL 17 + `pgvector` + `citext`). Conventions:

- Primary keys are named `<entity>Id` (uuid); timestamps are `dateCreated` / `dateUpdated`; tables are PascalCase plural (`@@map("Users")`).
- Every user-owned table carries a non-null `userId` from day one (single user for now; Postgres row-level security if it ever becomes multi-user). Child tables owned through their parent (`PipelineVersions`, `AppSavePoints`, `AppDataActions`, `Steps`, `Decisions`, `BuilderMessages`, `Takeovers`) don't; an integration test enforces this.
- **One way in** (M74): every Storm resource (an App, a pipeline, a type, a field, a stage, a topic, a site recipe, a document, a credential, a history collection) has an Id, an Acronym and a Title (`storm-signature.ts` in `@realentity/storm-shared`). The Id is what Storm refers to it by; the Acronym is the text's key (`snake_case`, unique in its scope, never changed; a path such as `reading_list/book/author` names a part from outside its scope); the Title is what people read, and a rename changes only it. A resource is named by a `StormSignature` (its id, or its acronym in its scope) or looked up by a `StormLookup` (a signature, or a title that exactly one answers: none or several is an error, never a pick). Each kind has one resolver (`packages/db/src/resources`), the only code that queries its tables: it gets by signature, finds by lookup, lists within a scope, and writes by signature only, never by a title or another field that can change; every call says whose resources it is about. The ESLint rule `storm/one-way-in` (`packages/config/eslint/one-way-in.mjs`) refuses a query of a resource's table, and raw SQL, anywhere else; the queries from before are allowed file by file (`one-way-in.allowed.json`), an allowance no longer used is reported, and M74 empties the list. Tests aren't checked. Apps and pipelines have theirs (M74-T2a): `Apps.acronym`, unique among the user's Apps; `Pipelines.acronym`, unique in the pipeline's App, and `Pipelines.appId`, the App its current version is in (`refs.appId`), kept by every save (M77-T3c2: required; an App with pipelines isn't deleted). A new one's acronym is made from its name (`acronymFromTitle`, Cyrillic transliterated) and made free (a pipeline's among all the user's pipelines, so it stays free wherever it moves); the migration gave the existing ones theirs the same way, in SQL. Their name is their title; their resolvers are `apps` and `pipelines` (`packages/db/src/resources`), and every query of them and their versions goes through these (M74-T2b): get or find one (`tryGet`, `tryFind`: none is null), list or count the owner's (the filters a call adds can't reach another user's), one with its current version (`current`) or the saved ones with theirs (`listCurrent`); a read may ask for relations or some fields, and keeps the id, acronym and title; `create` makes the acronym; `update` and `delete` go by signature and never change an id, owner or acronym; a version (`apps.versions`, `pipelines.versions`) by its id, only of the owner's. The owner is the user (`{ userId }`), or `ANY_OWNER` in the worker, only for what Storm itself started (a scheduled job, a run by its version's id); lint refuses `ANY_OWNER` in the api. In the api a resource a request names and nothing answers is a 404; a title several have, a 409. Their text has a `title:` and an `acronym:` (M74-T2c1; M74-T2d: never `name:`, the builder writes them too): an acronym a new one's text asks for is taken if free (else a 409), otherwise made from its title, and is written into the saved text (an App's source; a pipeline's definition); a save with another one is refused. A pipeline names its App by its acronym (`app:`), and the compiler matches it so; titles may repeat (`20270615000000_titles_not_unique`). An App file writes its App's acronym into it and its pipelines' `app:`; a copy gets free ones. M74-T2c2: one pipeline names another (`run:`, `run.finished`, `flow.later`) by its acronym, bare in its own App or as `app/pipeline`, and a use another App's (`uses.from.app`) by its acronym; an App file's pipeline keys are their acronyms. M74-T2d: outside its App (runs, the inbox, proposals, rules, slots, Telegram, the digests) a pipeline is shown under both titles, its App's and its own (`shownPipeline`: "Tables · Growth"), never saved so. With nothing named by title any more, a rename has nothing to follow: what rewrote the text under the names things have now, and the lookups by name of versions from before M39, are gone. M74-T4a: an App's data types, their fields (the stage's field among them) and their stages' states have ids too (`AppTypes`, `AppFields`, `AppStates`; their resolver, `appTypes`), each with its acronym (its key in the App's text, unique in its App or its type) and its title (a field's label, else its key); each save of the App keeps them (`keep`): a new acronym gets a new id, a kept one keeps its own, one removed goes for good, so written again later it is a new one. The migration gave the saved Apps theirs from their current versions. M74-T4b1: a type's `title:` is its own title, and the field it is named by is `titleField:` (was `title:`); a stage may give its states titles (`titles:`); a part without a title shows one made from its key (`titleFromAcronym`: `due_date` is "Due date"), and each save keeps the titles with the ids. M74-T4b2: these keys are acronyms like every other (`TYPE_NAME`, `ENTITY_FIELD`: snake_case, each part of a dotted field one, at most 64 characters): a type, a field, a stage's field, a state and a use; a key in another form is refused by the App's check, which says what it should be; pages show a type's and a state's title, never its key. M74-T4c: in the designer a type, field or state the App's saved version has is renamed by its title (a type's `title`, a field's `label`, a state's in `titles`); its acronym can be edited only until the App is first saved with it (to change it later: a new field, its values copied with the data actions, the old one removed). What reads another App's type (a use's choices, the map, what reads it, a use that no longer fits) names it by its title. M74-T5a: an App's data items (`DataEntities`), files (`AppFiles`) and uses chosen (`AppUses`) are read and written only through their resolvers (`dataItems`, `appFiles`, `appUses`), each call the owner's; a write into another user's App is none. M74-T5b1: they refer to their type by its id (a file to its field too, a use to the type it reads): what reads or writes them takes the App's ids once (`appTypes.ids`: acronym → id of its types, fields and states) and passes ids, so a type is never taken for another App's of the same acronym, nor a field for another type's; a type with data items can't be removed, a field removed takes its files, a type removed its uses (unfilled again). Data items seen at once (one save) are in the order of their keys. M74-T5b2: a data item's values and the user's are stored by their fields' ids (a dotted field's path is one id), what no field names as it came (`extra`, `mineExtra`); its stage by its state's id, its stage dates by their states' ids (one of a state removed since isn't read). The resolver turns them into acronyms and back (`toStored`, `fromStored` in `@realentity/storm-shared`), exactly: a data item reads back as it was written. A write of a stage the type doesn't have is refused. M74-T5b3: an encrypted field's value is sealed for its type's and field's ids and its data item's key (`sealedAt`, §7); one sealed before, by acronyms, doesn't open any more (a pipeline reads it as not set): nothing seals it again, it is entered again. M74-T5c: a pipeline's version holds the App's types it names (an entity trigger's, data.save's, data.read's, data.dedupe's `againstType`, file.keep's; `namedTypes`) by id, each with all its fields' and states' ids, as the App kept them when it was saved (`refs.types`). A step of it, or an item's button that starts it, takes them only while they are still those: one removed and made again since (the type, or any of its fields or states) stops the step, or refuses the button (409), saying which, until the pipeline is saved again (`AppPartIds`, `StormRemadeError`). A part added since, or one gone, is taken as the App has it now. An App's save already refuses to remove a type, field or state a pipeline's current version uses (M72-T7e); this also catches a run of a version from before, such as one waiting at a gate, and a field or state of its types it doesn't use, removed and made again (decided 2026-12-08: all of a type's, not only those it uses). M74-T6a1: topics and their sources behind their resolver (`topics`). M74-T6a2: a topic has an acronym, what a pipeline names it by (`topics: [..]` of topic.match, topic.extract, topic.tidy, git.changes, drive.changes; a draft's `topic:`), made from its name unless chosen when it is made, free among the user's topics, never `auto` or `none` (a draft's words for no one topic), and never changed; its name is its title. A save holds the topics a pipeline names by id (`namedTopics`, `refs.topics`) and refuses one the user has none of; a step takes them by those ids, and one deleted since stops it, though another topic has its acronym now. A version from before holds none: its steps take the user's topics of those acronyms. M74-T6b1: documents behind their resolver (`documents`). M74-T6b2: a document (`Documents`) is its identity: an acronym, what a pipeline names it by (browser.mapForm's `document` and `cv`, file.read's `document`, browser.agent's `documents`), made from its title unless chosen when it is made, free among the user's documents and never changed; its title, for people. Its content is its files (`DocumentFiles`): an upload under its acronym gives it a new current file and marks the one before replaced; removing it marks its current file replaced, and it keeps its acronym. A replaced file and its row stay: an approved payload names the exact file by its id (`documentFileId`) and SHA-256. A save holds the documents a pipeline names by id (`namedDocuments`, `refs.documents`); one the user has none of yet is a warning, held by none (decided 2026-12-09: an example names one before it is uploaded, Tenders' `company_profile`), and its steps take the user's document of that acronym when they run. A step takes the current file of the document it holds, and one deleted since, or with no current file, stops it. A version from before holds none: its steps take the user's documents of those acronyms. The existing documents were not converted (`20270620000000_document_identity`; decided 2026-12-09: the dev and shadow databases are made again). M74-T6c2: a site recipe (`Recipes`) is its identity too: an acronym, what `browser.extract`'s `recipes` and `browser.details`' and `browser.teach`'s `recipe` name it by, made from its title unless chosen, free among the user's recipes and never changed; its title, for people; and its site, the host of its list's address when it is made (import: its `url`; teach: the step's `url`), never changed: every version reads that site only, and another site's list under its acronym is refused (409). Its content is its versions (`RecipeVersions`); runs use the latest. A save holds the recipes a pipeline reads with by id (`namedRecipes`, `refs.recipes`; browser.teach's isn't: it makes the recipe); one the user hasn't got yet is a warning, held by none, and its steps take the user's recipe of that acronym when they run. A recipe removed and made again since a version was saved stops its runs (`StormRemadeError`). The Recipes endpoints address a recipe by its acronym. The existing recipes were not converted (`20270621000000_recipe_identity`). M74-T6d1: the collections data.save and data.history keep (`DataRecords`, `DataPoints`) behind their resolver (`collections`): within the user's, a row written by its collection and key, or marked removed by its id. M74-T6d2: a collection (`Collections`, one kind for data.save's rows and data.history's numbers) is its identity: an acronym, what a pipeline (data.save's and data.history's `collection`, data.dedupe's `againstCollection`) and an App (a list's `chart.history`, a view's `history.collection`, an import's `collection`) name it by, unique among the user's collections and never changed; its title, for people, made from its acronym. Its rows and numbers refer to it by id and are reached only through it. The first run that writes into one makes it (`collections.make`); a dry run, or a step or page that only reads one, never does, and reads one not made yet as empty. A save holds the collections a pipeline names that are there by id (`namedCollections`, `refs.collections`); one not made yet is fine (no warning), held by none: its steps take the user's of that acronym when they run, making it with the first write. One held that was removed and made again since stops the run (`StormRemadeError`); one removed with none in its place stops it too, until the pipeline is saved again. The existing rows were not converted (`20270622000000_collection_identity`). M74-T9a: credentials (`Credentials`) behind their resolver (`credentials`): one by its id within the user's, or by its name (Storm's own, a site's session), a write by its id, never its id or owner; their values stay sealed (§7). Key rotation and the restore drill's check go through it too, as `ANY_OWNER`, only in the worker. M74-T9b: email accounts (`EmailAccounts`) behind their resolver (`emailAccounts`): one by its id within the user's, or the user's default (the one marked, else the oldest), a write by its id, never its id or owner; their app passwords stay sealed (§7). Key rotation and the restore drill's check go through it too, as `ANY_OWNER`, only in the worker. M74-T9c: Google accounts (`GoogleAccounts`) behind their resolver (`googleAccounts`): one by its id within the user's, by its address (signing in as it again), or the user's default (the one marked, else the oldest), a write by its id, never its id or owner; marking one broken only while it is connected; their refresh tokens stay sealed (§7). Key rotation goes through it too, as `ANY_OWNER`, only in the worker. M74-T9d: the raw SQL of the vectors behind resolvers too: examples (`Examples`; their resolver, `examples`, §8): the user's closest of a step type and model, a new one of an approved proposal (one of the same proposal and step type stays), and the ones to embed again, as `ANY_OWNER` (the backfill), only in the worker; the facts' vectors and the passages of the topics' sources through `topics` (`facts`, `passages`), within the owner's: a fact embedded by its id, the closest passages by vector or by words, and a new passage only of the user's source, of its topic. Then the last raw SQL: what runs report through `runs` (each pipeline's latest run, a run's and a pipeline's cost, the month's spend against the budget, where the money went, a topic's cost), always the user's own (a run's and a pipeline's cost too, which counted any runs of the ids given); the plumbing through `database` (whether it answers, a transaction's advisory locks and how long they are waited for, pg_notify for the events); and the pipeline's row lock through `pipelines` (`lock`). The allowance is empty: raw SQL is only in the resolvers. M74-T9e: the topics' facts (`TopicFacts`) and their sources' passages (`TopicPassages`) behind `topics` too (`facts`, `passages`): listed and counted within the owner's, a fact written by its id (an undo makes one again under it), never its id or owner, and a source's passages removed or moved to another topic with it; `topic-memory` still records each change to them, and writes them through it in its transactions. M77-T1: an App is the user's (`USER`) or Storm's own (`SYSTEM`; `AppKind`): Topics, Site recipes and Daily digest (`SYSTEM_APPS` in `@realentity/storm-shared`), one of each per user, its `systemKey` saying which (a check: set exactly for `SYSTEM`; unique per user). The seed makes them with the user, the migration (`20270623000000_system_apps`) for the users there were, and `apps.system` when one is missing. One is a shell with no version: its screens and steps are Storm's code. Their acronyms are reserved: no App of the user's gets one (a text asking for one is refused like a taken one). The resolver never makes one through `create` nor turns an App into one, and refuses to delete one, rename it or give it a version (`StormSystemAppError`; in the api a 409, before anything of it goes: an uninstall, a save over it, a draft of it); it is pinned and paused as any App, and its pipelines are the user's own. M77-T2: a pipeline of one names it as any (`app: topics`); it compiles against what `systemAppDefinition` gives (its title and acronym, no types: its data is Storm's own tables), and its row is made if the user hasn't got it. Topics' three pipelines are set up into the Topics App (`examples/system/topics`), and its cards look only among its pipelines; the recipes' Teach and Try pipelines are made in Site recipes; the daily digest is set up into Daily digest (`examples/system/daily-digest`). M77-T2b: they are listed with the user's Apps (`system`: which; no version, no types) and in the launcher, each opening its own page (`opens`: `/topics`, `/recipes`, `/daily-digest`), as a square in the sidebar only when pinned; `GET /api/apps/system/:key` gives one for its page, with its pipelines. The Daily digest page sets up its pipeline (off) when it has none. M77-T3a: an App may have no types (`types:` left out): a small App, of a pipeline that keeps nothing; its page says it keeps no data. A new pipeline whose text names no App is saved into a new App of its own when asked (`newApp`: the pipeline editor's "in a new App of its own"), titled as it (its first 60 characters), both in one transaction; one that names its App is refused so. Its first dry run does the same (a pipeline is in an App from when it is first kept, its draft too): the App is made once the text compiles, and taken away again if the draft isn't kept; the editor then writes `app:` into the text, so the save goes to it. A draft discarded later leaves the App, the user's to delete. M77-T3b: the builder's proposal of a new pipeline that names no App is saved and dry-run the same way (the card says so); its chat's later proposals that name none stay in the App its pipeline is in. M77-T3c1: every pipeline is in an App: a save or a dry run of a text that names none, with none chosen, is refused (400, at `app`), and so is a file to import with such a pipeline; the editor offers no "in no App" (one from before shows so, to choose its App), and the builder, writing a pipeline again in its chat, keeps its App as it keeps its acronym. A pipeline titled as its App (a small App of its own) is shown by that title once. M77-T3c2: and so it is required: the migration (`20270624000000_every_pipeline_in_an_app`) put each pipeline of no App into one (the ones Storm's own Apps set up into those, told apart by their steps as their pages tell them; every other into a small App of its own, titled as it, its acronym the pipeline's made free), wrote that App into its current version and its draft (older versions as they were), then made `Pipelines.appId` required, an App with pipelines undeletable (checked at the end of the statement, so a user deleted goes with both), and dropped the scope of the pipelines of no App: a bare reference is a pipeline of the same App only. M77-T4: data.save's collections are retired: a pipeline's items are kept in a type of its App. data.save takes only `type` (its `collection` and `key` are gone, and data.dedupe's `againstCollection`); a text that still gives one is refused saying what to write instead (a step's `retired` inputs in the catalog). Their rows (`DataRecords`) are dropped, not moved (`20270625000000_collection_rows_retired`), with the resolver's `records` and the import that moved a collection into an App's type (M33-T5). `Collections` keep data.history's numbers only.
- `Credential.credentialId` is generated before insert because it is the AAD of the encrypted value (§7).

| Area | Models |
| --- | --- |
| Identity | `User`, `UserSession` (cookie token stored as SHA-256 only) |
| Pipelines | `Pipeline` (acronym, title, the App it is in; `enabled`: on its schedule; `essential`: exempt from the budget), `PipelineVersion` (`definition`, compiled `policy`, the `builderChatId` it came from), `BuilderChat` (model, tokens used, a question that only reads), `BuilderMessage` (transcript, proposal, cost), `Recipe` (acronym, title, site), `RecipeVersion` |
| Apps | `App` (acronym, title, `kind` and `systemKey`: the user's or Storm's own, `pausedAt`), `AppVersion`, `AppSavePoint`, `AppDraft` and `AppDraftVersion` (the builder's), `AppType`, `AppField`, `AppState` (the ids, acronyms and titles of its types, fields and states), `DataEntity` (its data items, their values by field ids, their stage by state ids), `AppFile`, `AppUse`, `AppDataAction` |
| Collections | `Collection` (acronym, title), `DataRecord` (data.save's rows), `DataPoint` (data.history's numbers) |
| Runs | `Run` (`resumeAt` when held back by a rate limit), `Step`, `Proposal` (linked to its gate `Step` and `forEach` item), `Decision`, `Takeover` (the live browser waiting for you), `Artifact` (screenshots, traces, downloads) |
| Learning | `Rule`, `Example` (`embedding vector(1024)`) |
| Topics (§8.1) | `Topic` (acronym; its name is its title), `TopicDirection`, `TopicSource` (a link and the last commit or changes token read), `TopicPassage` (the index: a cache, `embedding vector(1024)`), `TopicLink` (an email and a topic: how it was found, suggested or confirmed), `TopicFact` (statement, source, source date, status, what superseded it, pinned; its embedding, made when a draft first needs it), `TopicChange` (every change to a topic, for its history and undo; a split's or merge's moves), `TopicBackfill` (reading a topic's history: the estimate, the batches, the proposals), `TopicSuggestion` (suggested directions, topics and facts; a dismissed one is never made again), `TopicCost` (what the topic steps cost, by topic, day and step), `UnlinkedEmail` (triaged email no topic took: sender, subject and date, 30 days) |
| Secrets & settings | `Credential` (envelope-encrypted, `allowedHosts`), `EmailAccount`, `GoogleAccount` (sealed tokens), `Binding` (what fills a pipeline's or App's slot), `ModelSetting`, `UserSetting` (kill switch, global rate limits, budget) |
| Documents | `Document` (your CV and cover letters: acronym, title; under `DOCUMENTS_DIR`), `DocumentFile` (its files: an upload replaces the current one, old files kept for approved payloads) |

---

## 10. Repository layout

```text
realentity-storm/
├─ apps/
│  ├─ api/            # NestJS: REST + WebSocket, Prisma
│  │  └─ src/
│  │     ├─ builder/      # chat → pipeline definition (LLM + step catalog), diffs, dry runs
│  │     ├─ pipelines/    # pipelines, versions, enable/schedule
│  │     ├─ runs/  proposals/  decisions/  rules/  recipes/  jobs/  artifacts/
│  │     ├─ credentials/  # create / replace / delete (encrypt only, never returns values)
│  │     ├─ controls/     # kill switch, settings (global rate limits, budget)
│  │     ├─ settings/     # model routing
│  │     ├─ auth/         # single-user auth (password + TOTP)
│  │     └─ events/       # WebSocket gateway: run progress, WAITING_FOR_USER
│  ├─ worker/         # NestJS standalone: queue consumers
│  │  └─ src/
│  │     ├─ runner/        # interprets PipelineVersion, resume, retries, gates; policy guard; kill switch, rate limits, budget
│  │     ├─ jobs/          # pg-boss consumers: runs, scheduled triggers, schedule sync, recovery at startup
│  │     ├─ steps/         # one class per step type (email.*, browser.*, llm.*, data.*, file.*, gate.*, notify.*)
│  │     ├─ connectors/    # MailConnector (imap/smtp, later gmail api), job sources
│  │     ├─ browser/       # Playwright sessions, storageState, recipes, agent, takeover, CAPTCHA detection
│  │     ├─ secrets/       # decrypt + {{cred:*}} resolution + domain binding + LLM masking
│  │     └─ reflection/    # nightly rule + pipeline-improvement suggestions
│  ├─ web/            # React + Vite
│  │  └─ src/pages/   # Builder, Pipelines, PipelineDetail (chat + diff), Inbox, ProposalDetail,
│  │                  # RunDetail (live view), History, Rules, Recipes, Jobs, Credentials, Settings
│  └─ web-e2e/        # Playwright browser tests against the composed stack (test-only steps stand in for side effects)
├─ packages/
│  ├─ config/         # shared tsconfig + eslint configs
│  ├─ db/             # Prisma schema, migrations, seed, generated client (src/generated)
│  │  ├─ prisma/schema.prisma
│  │  └─ prisma.config.ts
│  ├─ shared/         # DTOs, enums, zod schemas (pipeline definition, payloads)
│  ├─ steps/          # step catalog metadata: names, input/output schemas, side-effect flags
│  ├─ llm/            # Claude client, model routing, caching, tool-use structured output
│  ├─ crypto/         # envelope encryption (seal / open / rewrap, key ring)
│  ├─ queue/          # pg-boss queues (shared by api and worker), cron schedule helpers
│  └─ testing/        # integration-test infrastructure: PostgreSQL (Testcontainers or local), migrate + seed
├─ pipelines/         # hand-written pipeline definitions (YAML) to paste into the web app; a test keeps them compiling
├─ py-worker/         # optional: local embeddings, OCR
├─ docker/
│  ├─ docker-compose.yml
│  └─ worker/         # Dockerfile: Playwright image + Xvfb + fluxbox + x11vnc + noVNC
├─ package.json       # turbo scripts (dev, build, lint, typecheck, test, db:*)
├─ pnpm-workspace.yaml  # workspaces + version catalog
├─ turbo.json
├─ .env.example
└─ README.md
```

Monorepo setup: **pnpm** workspaces with a version **catalog** in `pnpm-workspace.yaml` (packages use `"catalog:"`), **Turborepo** for tasks, internal packages via `workspace:*`. **Prisma 7.10.1** (`prisma`, `@prisma/client`, `@prisma/adapter-pg`), with the schema and client in `packages/db`.

---

## 11. Rollout (MVP order)

### Phase 0: Foundation

- Monorepo, Prisma schema, crypto package, auth.
- Pipeline definition schema + runner with a minimal step set (`data.*`, `llm.*`, `gate.*`, `notify.*`).
- Pipelines are **hand-written YAML** (loaded from files or pasted into the UI), validated by the same zod schema, with a review screen and dry run.
- Proposal inbox, policy layer, rate limits, kill switch.

### Phase 1: Email triage + reply drafts

- Steps: `email.fetch`, `email.classify`, `email.draftReply`, `gate.act`, `email.send` via IMAP/SMTP (`MailConnector`).
- Hand-written pipeline: "Every 15 minutes, check new mail; draft replies for anything from recruiters or clients."
- Edits are captured, so the learning loop starts here.

### Phase 1.5: Builder chat

- Chat → definition compiler (§2.1), diffs, pipeline-bound chat (§2.5).
- Built after 2–3 real pipelines have been written by hand, so the definition format is stable and the builder has known-good targets to produce. Safety doesn't depend on it: the runner only ever executes validated definitions.

### Phase 2: Job discovery + scoring

- Steps: `browser.extract` (headless, recipes), `data.dedupe`, `llm.classify`, `llm.score`, `gate.review`, `notify.digest`.
- Teach mode for the first recipes. No submissions in this phase.

### Phase 3: Application preparation

- Steps: `llm.generate` / `file.generate` (CV + cover letter), `browser.mapForm`, `gate.act`, `browser.fillAndSubmit` (headed, optional stop before submit).
- Live view + takeover required (worker image with Xvfb + noVNC).

### Phase 4: Generic forms, uploads, downloads, `browser.agent`

- Bounded browser agent for sites without recipes, with fallback from broken recipes.

> Large job platforms (e.g. LinkedIn) forbid automation in their terms. Use them for discovery via your own manual browsing or alerts only, and apply manually or on simpler company/ATS pages.

---

## 12. Reporting

- **Run page**: live view (only a step that opens a window draws on the display: teach mode, `browser.submit`, `browser.fillAndSubmit`, a step with `headed: true`, or one waiting for you; while a step works in the hidden browser, or between steps, the live view says so and shows the latest screenshot instead of an empty desktop), step timeline (per `forEach` item), screenshots, payloads, results, LLM usage, trace download. A failed run has **Retry from the failed step**: the failed steps run again, those before keep their outputs (no LLM call paid twice) and nothing that ran is repeated; not when a side effect failed (or was left running), since it may have gone out: that is a new run, after you checked, and the run's other proposals expire (none waits in the inbox for a run that can't go on).
- **Cost**: each run's LLM cost in the runs lists; on the pipeline page, its last 30 days (spent, runs, per run) and, for a schedule, about what a month costs (per run × how often it fires); enabling a schedule asks first, with that estimate.
- **Costs** (M28): every run of the last 7, 30 or 90 days and what it cost; per pipeline, its steps by share of the cost with model, calls per run and tokens per call (input, output, cache); a run opens to its steps. **Copy report** puts it all, with the model each task uses, on the clipboard as Markdown, to paste into a chat about cutting costs; **JSON** downloads the raw runs.
- **App reports**: tabs of the App, after its lists, one per `report:` page: tiles (counts, sums per currency, states reached, shares of another tile) over a period picked on the page, trends a point per day, week or month, and tables of the tiles by a field or a number's bands. Computed in memory from the type's newest entities, like a list; nothing in it knows what the type is.
- **History**: filter by pipeline, version, status, date, target.
- **Daily digest** (email or Telegram): what ran, what's waiting for you, failures, suggested rules and pipeline changes.
- **Notifications** when a run enters `WAITING_FOR_USER`: the Storm bot, with Approve / Reject / Open on each proposal (§2.7).

---

## 13. Deployment

`docker/docker-compose.yml` (outline):

```yaml
services:
  postgres:
    image: pgvector/pgvector:pg17
    environment:
      POSTGRES_USER: aime
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: aime
    volumes: [pgdata:/var/lib/postgresql/data]

  api:
    build: ../apps/api
    env_file: ../.env            # needs ENCRYPTION_KEY (seals credentials, opens integrations: Claude for the builder)
    depends_on: [postgres]

  worker:
    build: ./worker              # Playwright + Xvfb + fluxbox + x11vnc + noVNC
    env_file: ../.env            # needs ENCRYPTION_KEY (decrypt)
    environment:
      DISPLAY: ":99"
    depends_on: [postgres]
    volumes:
      - artifacts:/data/artifacts
    # noVNC listens on 6080 — reachable only via the reverse proxy on the private network
    shm_size: "1gb"              # Chromium needs more than the 64MB default

  web:
    build: ../apps/web           # static build served by caddy/nginx
    # also proxies /api → api:3000 and /vnc → worker:6080

  # py-worker:                   # optional: local embeddings
  #   build: ../py-worker

volumes: { pgdata: {}, artifacts: {} }
```

Expose services only on a private network or VPN (e.g. Tailscale, with its HTTPS certificates in front). No public ports.

The real setup: [docker/compose.yml](../docker/compose.yml), images from [docker/Dockerfile](../docker/Dockerfile), run with [docker/storm](../docker/storm), with a PostgreSQL of your own and HTTPS in front. Install, updates, restore and checks: [docs/self-hosting.md](self-hosting.md).

---

## 14. Environment variables (`.env.example`)

```text
# Database
DATABASE_URL=postgresql://aime:aime@postgres:5432/aime
POSTGRES_PASSWORD=aime

# Encryption — 32 random bytes: openssl rand -hex 32 (or -base64 32)
# BACK THIS UP SEPARATELY. Losing it = losing all stored credentials.
ENCRYPTION_KEY=
ENCRYPTION_KEY_VERSION=1

# AI: nothing here (M62). Claude, the model servers, the models per task, the embeddings, the monthly budget and the
# builder's limits are set up in Settings -> AI; their keys sealed with the integration key (section 7).

# Mail: nothing here (M50-T7). Email accounts are added in Settings: their servers, and the app password stored
# encrypted in the DB (an EmailAccount, sealed like a credential; TLS off only for a local test server).
# Google, Telegram, the hooks address, the run limits: nothing here (M63). Google's OAuth client (Settings -> Google),
# the Storm bot and the hooks address (Settings -> Telegram), the run files' retention, the takeover timeout and the
# download limit (Settings -> Runs & browser); the secrets sealed with the integration key (section 7).

# API
API_HOST=127.0.0.1
API_PORT=3000
# The address the browser uses behind a proxy (e.g. https://storm.example.com)
APP_ORIGIN=

# App auth (single user): pnpm auth:setup prints the hash and a new TOTP secret
APP_ADMIN_EMAIL=me@localhost
APP_ADMIN_PASSWORD_HASH=
APP_TOTP_SECRET=
SESSION_TTL_HOURS=168

# Browser / live view (the worker image sets DISPLAY=:99 and ARTIFACTS_DIR=/data/artifacts)
# Your documents (CV, cover letters) that application forms attach: the api writes, the worker only reads (except documents/app-files, which file.keep writes)
DOCUMENTS_DIR=data/documents
# STORM_DATA_DIR can put the run files and the documents on another disk (docker/compose.yml)
# x11vnc's passwords: full control, and view-only (input ignored); VNC uses the first 8 characters. Empty: no live view
VNC_PASSWORD=
VNC_VIEW_PASSWORD=
# Headed runs are always one at a time (one display): the runs-headed queue is a pg-boss singleton queue

# The host's own jobs reporting to the Health page (M26)
HEALTH_REPORT_TOKEN=
```

---

## 15. Local development

```bash
# prerequisites: Node 22.12+ or 24, pnpm 10, Docker
pnpm install
docker compose -f docker/docker-compose.yml up -d postgres
pnpm db:migrate                # prisma migrate dev in packages/db
pnpm --filter @realentity/storm-worker exec playwright install chromium

pnpm dev                       # turbo: api, worker (headless: false → browser opens on the dev machine), web

pnpm test                      # unit tests (Jest; Vitest for web)
pnpm test:e2e                  # integration tests: PostgreSQL in Testcontainers (E2E_INFRA=local: a temporary database)
pnpm coverage                  # coverage, once pnpm test and pnpm test:e2e ran with STORM_COVERAGE=1 (M73-T2)
pnpm mutation compiler          # mutation testing of a critical part (compiler, policy-guard); --pass 2 for its survivors (M73-T4)
pnpm --filter @realentity/storm-web-e2e exec playwright install chromium
pnpm test:web                  # browser tests (Playwright) against the composed stack: database, api, worker, web
pnpm --filter @realentity/storm-worker eval:email   # LLM evals (real Claude API, ~$0.13): email triage accuracy, reply drafts
pnpm --filter @realentity/storm-api eval:builder -- --list   # M67: the builder's cases (one per example App and pipeline) and what no case uses; no model called
pnpm --filter @realentity/storm-api eval:builder -- --only bills --runs 3   # the builder rebuilds them from plain descriptions (real Claude API, Docker; cost per case reported)
pnpm --filter @realentity/storm-api eval:builder -- --rescore evals/results/<file>.json   # a run's saved answers judged again by the rules as they are now; no model called
```

The eval compares what matters, not the wording: a trigger by what it points at, the kinds of steps (the ones that
only shape data may differ, and the order), each side effect (once or per item, and the kind of place it goes to),
slots and limits; an App's types, keys, stages, at least its fields of mine and the moves its pipelines make, its
reports, slots and uses (`appDifferences`, `pipelineDifferences` in `packages/steps/src/equivalence.ts`).
It runs on the engine as a chat does (M72): each case is a starting workspace and what the user says; the workspace is
set up through a test api with its database (an example App installed, some of its pipelines left out, a pipeline,
what the designer has open), what the user says goes to the chat, and the chat's answers are judged. The good answers
recorded from paid runs (`evals/recordings.json`) are replayed the same way in CI, the model answering as it did then
(`builder-replay.e2e-spec.ts`): a change to the engine that a good answer no longer gets through fails there, for free.

Coverage (M73-T2): with `STORM_COVERAGE=1`, the unit and integration tests write V8 coverage per package
(`<package>/coverage/<unit|e2e>`; Jest through `packages/config/coverage-tools/jest.cjs`, the web app's Vitest through
its `vite.config.ts`). Jest's root is then the repository's, so a package's built code counts wherever it runs, against
its source through the source maps: an api test that runs the compiler counts for `packages/steps`. `pnpm coverage`
merges the runs by line (a line is covered when any run covered it; a branch by where it starts) and writes
`coverage/summary.md`, `coverage/files.md` (per file, most lines not covered first) and `coverage/summary.json`. CI
measures it once a week and on a run by hand (M79-T5), in one job, and puts the summary on the run's page, the files in
its download; the pull requests don't, so they are faster, and V8's crash now and then in the api's long run with
coverage on (in the debugger Jest's coverage turns on) holds none of them up: the weekly run is run again when it does.
A pull request's full CI is jobs side by side: the quick checks, the worker's and the api's integration tests, and the
browser tests in three parts, each with its own stack (`E2E_SHARD`). V8
counts a line as covered when the code around it ran, so the lines read high: the branches say more. There is no
floor: the critical parts (the compiler, the policy guard, the runner and triggers, sealing, the gates, the resources)
are listed on their own, to be covered well first. The browser tests aren't measured.

Mutation testing (M73-T4): coverage says a line ran, not that a test would notice it wrong. `pnpm mutation <part>`
(`packages/config/mutation-tools/mutate.mjs`, our own, no Stryker) changes one line of the part's source at a time
(`===` for `!==`, `<` for `<=`, `&&` for `||`, a `!` dropped, `true` for `false`, ...) and runs its tests on each: pass 1
its own unit tests, pass 2 (`--pass 2`) the survivors against integration tests too (Docker; the package built first
when they use its built code). What survives both is a test missing or a change that means the same; each is read.
Results go to `coverage/mutation/<part>.json` as they come (a run stopped goes on where it was) and the survivors to
`<part>.md`. The parts: the compiler and the policy guard. It isn't in CI (a pass takes up to two hours): run it after
changing them.

**Mail (Phase 1):** in Gmail, turn on 2-step verification and create an app password. In Settings → Email
add the Gmail address with that app password (several accounts are fine: one is the default, and a pipeline's email
slot picks another; M50-T7). Then install an App that reads your mail (Follow-ups, Meetings, Bills) from the Apps
page, or set up Topics' replies. Every email it would send waits in the inbox until you press Act.

---

## 16. Security checklist

- [ ] No public ports, private network or VPN only; the public hooks address reaches only the hooks-only site (`POST /hooks/*`)
- [ ] Single-user auth with TOTP on the web UI
- [ ] `ENCRYPTION_KEY` only in `.env`, backed up separately from DB backups
- [ ] Credentials: encrypted with AES-256-GCM envelope encryption, AAD = row ID, write-only via API
- [ ] Only the worker decrypts; values never in logs, prompts, traces or screenshots
- [ ] Domain binding: credentials filled only on hosts in `allowedHosts` (exact or explicit wildcard)
- [ ] Credential values and filled credential fields masked in snapshots/screenshots sent to the LLM
- [ ] Pipelines built only from the step catalog; definitions validated with zod
- [ ] Gates auto-inserted before every side-effect step; not removable in v1
- [ ] External forms use map → gate → act; attaching a file counts as an upload
- [ ] Policy layer enforces static and provenance-based targets; new domains flagged at the gate
- [ ] Per-step-type rate limits; kill switch pauses everything and cancels queued side effects
- [ ] Executed payload must match the hash of the approved payload
- [ ] Untrusted content (email/page/file text) is clearly delimited in prompts and never treated as instructions
- [ ] `page.data` reads like `http.fetch`, and its browser pages go only to allowed hosts
- [ ] Each Google account's refresh token is sealed like a credential (AAD: the account's id) and opened only by the worker; a refused connection pauses the run for a reconnect instead of failing it
- [ ] Facts about you are written only by your approvals, your answers and the Profile page, never by a page or the LLM alone; a fact the LLM cites must be one of yours, with your answer
- [ ] A topic's facts and directions are written only by your approvals and your edits, never by an email's or a document's text or the LLM alone; something that looks like a secret is never proposed as a fact, nor written by you (§8.1)
- [ ] Topic sources are read with read-only access (a read-only repository token, opened for api.github.com only; Drive through a Google account's read-only scope), and their passages reach prompts delimited as untrusted data (§8.1)
- [ ] `calendar.create`'s guests can't come from LLM output (they are recipient targets), and Google emails them only after Act
- [ ] Browser pages that explore or act (agent, upload, submit, page.data) go only to allowed sites, every redirect checked before it is followed
- [ ] `data.map` runs only a JSONata expression over its input (no network or code), with a time, depth and length limit
- [ ] `http.fetch` reads only hosts on the pipeline's allowedDomains and connects only to public addresses (checked after DNS, on IP literals and every redirect; no cookies). M59-T6: a `url` that is exactly a field of mine of an App's data item (a Feed's, typed by the user; the compiler's `policy.ownHosts`) is read on its own host too, still public only, and its redirects still need allowedDomains
- [ ] `db.query` connects only to the host its database credential allows (checked once the URL is opened), runs one statement (extended protocol) as a subquery in a READ ONLY transaction (also forced in the connection's options) that is rolled back, with a statement timeout and a row cap; the connection URL never appears in errors
- [ ] `http.request` runs only after Act, to a host the policy allows (literal, from data, or approved at the gate), never a private address, following no redirect
- [ ] An API key in `http.fetch` or `http.request` (`{{cred:<slot>}}` in `headers` or `query` only) is opened for the address's host and every redirect must stay on the credential's hosts; such a read isn't cached, and the key is masked in the response, errors and outputs; the step's stored input keeps the reference
- [ ] An App's encrypted field is sealed by the api on save and opened only by the worker, in `data.save` (sealed again) and in `http.request` after its gate; every other step, answer, log, Telegram message and the LLM see `***`, and the compiler refuses a handle elsewhere (§7)
- [ ] A credential field holds only a credential of yours allowed on its `for` host, set only on a `mine` type; pipelines get a sealed handle, opened by the worker only for a host the credential allows, on every redirect too (§7)
- [ ] A batch is approved only as it was shown: each item keeps its own payload hash, and Telegram's Approve all carries a hash of the batch's proposals (one decided since refuses it); new targets are approved in Storm (§3)
- [ ] A target from an App's data (a field of a type pipelines write) is approved only ticked, in Storm, and known only to that App once its side effect is done; Forget makes it new again (§3)
- [ ] M81: the public API (`/api/v1`) and MCP (`/api/mcp`) take an access token only, never the session cookie; every other route refuses a bearer token; one global guard decides by the route's kind, and a test reads every route from Nest to check it (docs/api.md)
- [ ] An access token is shown once and kept only as its SHA-256; it is checked on every call (expiry, revocation, no cache); every refusal is the same 401; calls with a token are limited per token, and addresses sending wrong tokens are blocked for a while and told on Telegram; a call with an `Origin` (a web page) is refused
- [ ] M82: a token's Design right reaches none of the user's data: Storm's steps, formats, rules and examples, and `check` (the import check without its save: names, ids and counts of the user's, never a value); a token never saves or installs an App, the user imports the file; without Design the design routes are 404 and the tools aren't listed
- [ ] A token reaches only what its grants name (an App and a type: read, write, `changeMine`; the App: run; never a type it doesn't name): anything else is a 404, as if it weren't there; credentials, encrypted fields, settings, integrations, tokens and definitions are never served; a field of mine, or a type of mine, is written only with `changeMine`; a ref only to a type the token reads
- [ ] A run a token starts is a Run: its gates still stop it for approval in Storm, the kill switch and paused Apps hold; a token reads only the runs it started, never their steps' outputs, and starts no dry run (it would be tried with a past event); every call goes into its access log by the route's pattern, never a value
- [ ] Auto-approve is a pipeline's switch, never in its YAML, for the version it was turned on for, only for runs you start and only when every target is written in the pipeline; a dry run never acts (§3)
- [ ] Telegram and webhook calls carry their own secret (bot header + your user id; per-pipeline HMAC or token); signatures checked by the worker; a webhook body is never a target
- [ ] `browser.agent` limited by domain allowlist, action budget and fixed action set; it submits and uploads nothing
- [ ] noVNC password-protected, view-only by default
- [ ] Downloads go to a quarantine folder; type and size checked before processing
- [ ] Playwright `storageState` stored only as encrypted credentials; no plaintext profile folders
- [ ] LLM monthly budget limit
- [ ] Backups: Postgres dump + artifacts (+ key stored elsewhere)
