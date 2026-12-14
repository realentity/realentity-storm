# Glossary

One terminology for the people who use Storm, the people who build it, and its AI. When a word here and a word elsewhere
disagree, this file is right and the other place is fixed. A term marked *proposed* is agreed in direction but not
built yet; *in the code* gives the name the code uses where it differs.

## The idea

An **App** is a sequence of actions that read data, change it and save it (its **pipelines**: the business logic),
and screens where the user works with that data and starts those actions (its **pages**). Everything in Storm is
saved and works by **Id**; one resource names another in the text by its **Acronym**; people read its **Title**.

**Storm is generic.** Every capability works for any App: a type, a field, a page, a control, a step, a connector.
Nothing is built for one App. When something seems to need its own code, the question first is "how could this be
generic?", and it is asked before it is built.

## How the objects connect

```text
App ─┬─ data types ─┬─ fields ── a control (to read, enter and filter)
     │              ├─ stages ── states, moves
     │              └─ data items (saved, by the type's key)
     ├─ pages: list, view, form, report (which fields, never how)
     ├─ pipelines ── steps ── items (between steps) ── data.save → data items
     │                 └─ triggers (a schedule, a webhook, an email, a data item's change or button, another pipeline)
     ├─ uses (another App's data type)
     └─ slots ── bindings ── credentials, connectors, accounts

Shared by every App: credentials, connectors (proposed), topics, site recipes, documents.
Outside data → a read (http.fetch, db.query, …) → a mapper (data.mapTo) → a data type.
```

## Naming: Id, Acronym, Title

Every Storm **resource** (an App, a pipeline, a data type, a field, a state, a topic, a site recipe, a document, a
credential, a history collection) has three names (design.md §9, "One way in"):

- **Id**: a UUID. What Storm refers to it by, inside: in the database and in saved versions. Never shown to people,
  never written by them.
- **Acronym**: its key in the text (YAML), `snake_case`: lowercase `a-z` and `0-9` in words joined by one `_`,
  starting with a letter, at most 64 characters (`job_search`, `due_date`). Unique in its scope (an App among the
  user's Apps, a field in its type, a state in its stage). Never changed: a new acronym is a new resource. A **path**
  names a part from outside its scope: `reading_list/book/author`.
- **Title**: what people read ("Job search", "Due date"). May repeat, may change; a rename changes only the title.
  A part without a title shows one made from its acronym (`due_date` is "Due date").

A resource is named by a **signature** (its id, or its acronym in its scope) or found by a **lookup** (a signature,
or a title that exactly one resource has: none or several is an error, never a guess).

"Key" is not a name of a resource: a data type's **key** is the field that tells its data items apart (below).

## Apps and their data

- **App**: a user's application, written as one YAML text: its acronym and title, its data types, its pages, its
  slots, its uses of other Apps' data types, and the pipelines that belong to it. Saved in versions.
- **Data type** (a **type**): a kind of record an App keeps, such as `bill` or `job_offer`: its fields, its key, its
  title field, its stages. Written under the App's `types:`.
- **Field**: one value of a type's data items (`due_date`), with a **kind** (text, long text, number, money, date,
  date and time, url, email, yes/no, enum, list, file, image, ref, credential), and whether it is required. A dotted
  field (`issuer.legal_name`) is a value inside an object; each part is an acronym.
- **Key** (of a type): the field whose value tells one data item from another (`key: number`); a pipeline saving an
  item with the same key updates that data item.
- **Title field** (`titleField:`): the field a data item is named by on its pages; default the key.
- **Mine**: a field (or a whole type) only the user writes, on forms; pipelines read it and never write it.
- **Stage**, **state**, **move**: a type's stage is a field that moves its data items through states (`to_pay` →
  `paid`), as its moves allow (by the user, by a pipeline): a state machine of the type, not of the App (an App has
  one for each type with stages). Each state is an acronym with a title.
- **Data item**: one saved record of a data type: what pipelines wrote, what the user set (mine), its state.
  *In the code:* entity (`DataEntities`).
- **Ref**: a field that points at a data item of another type (`to: payee`), of its App or of a use.
- **Use**: an App's reading of another App's data type (`uses:`): a name, the App and type it reads, and the fields.

## Pages and controls

- **Page**: a screen of an App. A **list** shows a type's data items (columns, filters, groups with totals, moves on
  the rows); a **view** is one data item's own page (its fields, sections, history, buttons); a **form** adds or edits
  one (shown in a **modal** where a list adds one); a **report** shows counts and sums over time.
- **Control** (`control:` on a field): how a field is read, entered and filtered, all three, on every page that shows
  it (a list's column and filter, a view, a form). Every field has its kind's default, never written; a field writes
  only a custom one, by its acronym, Storm's own: `buttons` (an enum; a list of text with `values`), `switch` (yes/no),
  `chips` (a list of text), `calendar` (a date) or `select` with its source inline. A page says which fields it shows
  and filters, never how.
- **Select source** (`control: { select: { from, where, sort, display, value } }`): a query of the App's own data
  items that gives a field its choices, and a list filtering by it its own. It reads only Storm's data. A filter's
  other choices and counts (an enum's values, a list's values in use, a calendar's days) Storm makes from the field.
- **Buttons**: a page's actions run a pipeline (`run:`); a stage's moves are buttons too.

## Pipelines and runs

- **Pipeline**: steps that run in order, started by a trigger, always in an App (`app:`; M77: a small App of its own when
  it connects to nothing). Saved in versions.
- **Step**: one action of a pipeline (`id`, `type`, `with`): its **step type** (`http.get`, `llm.extract`,
  `data.save`, ...) from the step catalog (capabilities.md §4). A step's **output** is read by later steps through
  **references** (`{{fetch.items}}`).
- **Item**: a JSON object passing between a pipeline's steps: what a step gives (often a list of them, `items`), and
  what `data.save` saves as a data item. Its keys are its own; it becomes a data item only through a type, whose fields
  it fills by their exact acronyms.
- **Trigger**: what starts a pipeline: a schedule, a webhook, an email, a data item's change or button, another
  pipeline's end, the user.
- **Run**: one execution of a pipeline version: its steps' results, its status, its files.
- **Gate** and **proposal**: a step that waits for the user; a proposal is what it asks them to approve.
- **Collection**: the numbers a pipeline keeps over time (`data.history`), for charts and alerts, named by its acronym
  (`listing_prices`) and made by the first run that writes into it. (M77: a pipeline's items are kept in a type of its
  App; data.save's own lists are retired.)

## Shared by every App

Kept in their own tables, used by many Apps, never written into an App's text but named by its slots or by acronym:

- **Credential**: a secret (a token, a password), sealed in the database; pipelines and the model see only a reference
  (`{{cred:mail}}`).
- **Slot** and **binding**: a slot (`needs:`) says what an App or a pipeline needs from outside (an email account, a
  credential, a calendar) without naming one; a binding is the user's choice that fills it.
- **Topic**: a subject the user follows (a project, a client), with its sources, facts and emails (topics.md).
- **Site recipe**: the saved, replayable steps a browser takes on one website.
- **Document**: one of the user's files (a CV, a cover letter) that forms attach.
- **Connection**: an outside system as Storm reaches it, by its address: an API's origin (`https://api.example.com`),
  a database (`postgres://host:port/database`), a mail server (`imap://`, `smtp://host:port`), Google, Telegram's Bot
  API. Not a resource of its own: every outside request a step makes is logged under it (30 days, never a secret), and
  Settings → *Outside systems* lists each with the Apps and pipelines that use it, what reaches it, when it last
  worked and its failures (M75-T4; *outside request* in the code).
- **Connector** (*proposed* as a resource): a connection given settings of its own that pipelines share (a session,
  the pages of an answer, a rate limit), with its credential. Not built: credentials stay as they are (an API's
  secret, a database's connection string) until a case needs one (Bluesky's session, M59-T8). Today the email
  accounts, the Google accounts and the Telegram bot each have their own table and steps, and `MailConnector` is an
  interface in the code.

## Reading outside data (M75)

- Outside data (an API's JSON, a database's rows, a feed, a mailbox) rarely has a type's shape: its keys are its own
  (`dueDate`), nested, in lists. Storm never guesses how they match: `data.save` matches an item's keys to a type's
  fields exactly.
- Reading and mapping are two steps. A **read** (`http.fetch`, `db.query`, the email, Google and Telegram steps)
  reaches a connection; a **read failure** says its kind: `connection` (it can't be reached), `auth` (the credential
  doesn't work), `answer` (the request failed), `shape` (the answer can't be read), or `mapping` (data items can't be
  made of it, item by item, left out and said).
- A **mapper** (`data.mapTo`) maps items of another shape onto a data type: for each field of the type, the path of
  its value in an item (`issuer.legalName`, `lines[0].amount`, `labels[].name`). Written from the type's side, field
  by field; nothing computed (that is `data.map`'s). Checked when the pipeline is saved; its items have the type's
  shape, so the save after it is checked too. An item it can't map is left out and said, never saved by a guess.
- The user sets it on its own page, from a sample (*Map onto* on its card): the type's fields on one side, the
  sample's values as a tree on the other, the items mapped under them. The builder asks whether to propose one or
  leave it to the user; a mapping it proposes is listed on its proposal, field by field, for the user to check before
  it is saved.

## Decided

- 2026-12-07: outside data is never matched to a type by a guess: `data.save` matches keys exactly (M74-T4b2).
- 2026-12-07: a saved record of a type is a **data item** (*entity* in the code); an **item** is the JSON between
  steps.
- 2026-12-07: a **data source** queries the App's own data items; the outside side is a **connector** and its
  **mapper** (M75).
- 2026-12-13: reading and mapping are two steps (a read, then `data.mapTo`); no connector resource in M75: the outside
  requests are logged by connection, and a connector comes when a session, pages or a shared rate limit need one
  (M59-T8 first); a read failure says its kind.
- 2026-12-07: every capability is generic; anything that seems to need its own code is asked about first ("how
  could this be generic?").
- 2026-12-07: per-field controls (a default to read and to enter, a custom one where needed) are the model; today's
  controls are filter and read controls of pages, and form inputs drawn from the kind.
- 2026-12-12: one `control:` per field sets how it is read, entered and filtered; no page says how (a page's
  `controls:`, `sources:` and a column's `control:` are refused); a `select`'s source is written on the field (M76).
