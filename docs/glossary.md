# Glossary

The words Storm's code, docs and chats use, each in one meaning. When a word here and a word elsewhere disagree, this
file is right and the other place is fixed. A term marked *proposed* is agreed in direction but not built yet.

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

"Key" is not a name of a resource: a data type's **key** is the field that tells its entities apart (below).

## Apps and their data

- **App**: a user's application, written as one YAML text: its acronym and title, its data types, its pages, its
  slots, its uses of other Apps' types, and the pipelines that belong to it. Saved in versions.
- **Data type** (a **type**): a kind of record an App keeps, such as `bill` or `job_offer`: its fields, its key, its
  title field, its stages. Written under the App's `types:`.
- **Field**: one value of a type's records (`due_date`), with a **kind** (text, number, money, date, url, email,
  yes/no, enum, list, file, image, ref, credential, ...), and whether it is required. A dotted field
  (`issuer.legal_name`) is a value inside an object; each part is an acronym.
- **Key** (of a type): the field whose value tells one entity from another (`key: number`); a pipeline saving an
  item with the same key updates that entity.
- **Title field** (`titleField:`): the field an entity is named by on its pages; default the key.
- **Mine**: a field (or a whole type) only the user writes, on forms; pipelines read it and never write it.
- **Stage** and **state**: a type's stage is a field that moves an entity through states (`to_pay` → `paid`), as its
  **moves** allow (by the user, by a pipeline). Each state is an acronym with a title.
- **Entity**: one saved record of a data type (the table `DataEntities`): what pipelines wrote (`value`), what the user
  set (`mine`), its stage. Not "record" or "data item": an **item** is what passes between steps (below).
- **Ref**: a field that points at an entity of another type (`to: payee`), of its App or of a use.
- **Use**: an App's reading of another App's type (`uses:`): a name, the App and type it reads, and the fields.
- **Page**: what an App shows: a **list** of a type's entities, an entity's **view**, a **form** to add or edit one, a
  **report** of counts and sums over time.
- **Page source** (`sources:` on a list page): a named query of the App's own data, such as the distinct values of a
  field, that gives a page's filter or a field its choices. Internal: it reads only Storm's data. Never "data
  source": a **source** is outside Storm (below).
- **Slot** (an App's or a pipeline's `needs:`) and **binding**: a slot says what a pipeline needs from outside (an
  email account, a credential, a calendar) without naming one; a binding is the user's choice that fills it.

## Pipelines and runs

- **Pipeline**: steps that run in order, started by a trigger: of an App (`app:`) or of no App. Saved in versions.
- **Step**: one action of a pipeline (`id`, `type`, `with`): its **step type** (`http.get`, `llm.extract`,
  `data.save`, ...) from the step catalog (capabilities.md §4). A step's **output** is read by later steps through
  **references** (`{{fetch.items}}`).
- **Item**: a JSON object passing through a pipeline: what a step gives (often a list of them, `items`) and what
  `data.save` saves as an entity. An item has keys of its own; it becomes an entity only through a type.
- **Trigger**: what starts a pipeline: a schedule, a webhook, an email, an entity's change or button, another
  pipeline's end, the user.
- **Run**: one execution of a pipeline version: its steps' results, its status, its files.
- **Gate** and **proposal**: a step that waits for the user; a proposal is what it asks them to approve.
- **Collection**: a pipeline's own named list, outside any App (`data.save` with `collection:`), one record per key.
- **History collection**: numbers over time (`data.history`), for charts and alerts.

## Outside Storm

- **Credential**: a secret (a token, a password), sealed in the database; pipelines and the model see only a reference
  (`{{cred:mail}}`).
- **Connector** (in code): the code that talks to an outside service of one kind (`MailConnector` for IMAP/SMTP).
- **Site recipe**: the saved, replayable steps a browser takes on one website.
- **Topic**: a subject the user follows (a project, a client), with its sources, facts and emails (topics.md).
- **Document**: one of the user's files (a CV, a cover letter) that forms attach.

## Reading outside data (*proposed*)

Agreed in direction, to be designed and built:

- Data from outside Storm (an API's JSON, a database table, a file, a mailbox, a website) rarely has a type's shape:
  its keys are its own (`dueDate`), nested, in lists. Storm never guesses how they match: `data.save` matches an item's
  keys to a type's fields exactly.
- A **source** is a generic Storm resource (an Id, an Acronym, a Title) for one place outside data is read from: how
  to read it (an API's address and credential slot, a table, a file), and its **mapping**. Pipelines name it by its
  acronym. Its own milestone, after M74 (the mapping names a type's fields, by id since M74-T5).
- A **mapping** says, for each field of the target data type, where its value is in the source: a path into the
  source's data (`issuer.legalName`), nested objects and lists included, and where the list of records is. The target
  is always known (the type the data is saved as), so the mapping is written from the type's side, field by field. It
  is set when the pipeline is made and checked when it is saved (each target a field of the type, each required field
  given); then it runs as any step. A record it can't map is reported, never saved by a guess.
- The user sets it on its own page, from a sample of the source: the type's fields on one side, the sample's values on
  the other. The builder asks whether to propose one or leave it to them; a mapping it proposes is shown for the user
  to check before it is used.

## Decided

- 2026-12-07: a saved record of a type stays an **entity**; **item** is the JSON between steps.
- 2026-12-07: what Storm reads outside data from is a **source**; the query of the App's own data a page uses is a
  **page source** (the code's comments that call it `DataSource` follow).
- 2026-12-07: outside data is never matched to a type by a guess: `data.save` matches keys exactly (M74-T4b2), and
  until sources and their mappings are built, a pipeline maps what it reads with `data.map`.
