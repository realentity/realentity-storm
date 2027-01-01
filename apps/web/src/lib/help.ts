/**
 * M38-T3: what each control of the editors is for, and where what it sets is used: shown as its tooltip, and beside the
 * headings that have an info icon. One place, so the sentences stay alike.
 */
export const HELP = {
  // The App.
  appName:
    "The App's title: what you read, changed freely. Its acronym (`acronym:`, made from the title when it is first saved, never changed) is how its pipelines belong to it (`app:`).",
  appIcon: "The App's icon: on its tile on Home, at the top of its pages, and on the Apps page.",
  appDescription: "What the App keeps, in a sentence. Shown on the App's page, and read by the builder when it proposes changes to it.",
  appCategory: "The group it is shown in on the Apps page: a word or a few, yours (Money, Home & life, DevOps). Apps with the same one, whatever its case, are together; left empty, under Other.",

  // Types and fields.
  typeName: "The type's acronym: snake_case (job_offer). Pipelines save and read it by this name (data.save, data.read).",
  typeTitle: "The type's title, what people read. By default made from its acronym (job_offer: Job offer). Renaming the type is changing this.",
  typeNameSaved:
    "The type's acronym, as pipelines save and read it. Saved, it never changes: rename the type by its title. To key it another way, add a new type and move its entities there.",
  typeMine: "Mine: you add, change and delete its entities on its pages; pipelines only read them.",
  typeKey: "The field that tells one entity from another. A pipeline saving the same key again updates that entity instead of adding one.",
  typeTitleField: "The field that names an entity (titleField): the link on its list, the heading of its page. By default its key.",
  typeDescription: "What one of them is, in a sentence. The builder reads it when it drafts pipelines or changes the type.",
  newType: "A new type's name, as people read it (Job offer); its acronym is made from it (job_offer).",
  fieldName: "The field's acronym, as pipelines write it: snake_case (due_date). Until the App is saved with it, renaming it renames it on the App's pages too.",
  fieldNameSaved:
    "The field's acronym, as pipelines write it. Saved, it never changes: rename the field by its label. To key it another way, add a new field and copy the values over with the App's data actions, then remove this one.",
  fieldKind: "How its value is read and shown: text, long text, a number, money, a date, a link, an email, yes/no, a choice, a list.",
  fieldLabel: "Its title, what people read on the pages. Left empty, it is made from the field's acronym (due_date: Due date). Renaming the field is changing this.",
  fieldRequired: "Required: a pipeline's save without it is refused, so every entity has it.",
  fieldMine: "Mine: you set it on the entity's page; pipelines never write it (your notes, a rating, a choice of yours).",
  fieldRef:
    "Points at: an entity of this type, picked from a list on the form (it keeps that entity's key); its page can list what points at it (related).",
  fieldEncrypted:
    "Encrypted: kept sealed in the database like a credential, never shown again (a token, a password to send elsewhere). Pipelines see ***; only http.request sends it.",
  fieldValues: "The choices it can be, separated by commas. They are also its filter's values.",
  fieldControl:
    "How it is read, entered and filtered, on every page: its kind's default, or one of Storm's controls (buttons, a switch, chips, a calendar, a select of another type's data items).",
  fieldControlFrom: "The type whose data items are its choices.",
  fieldControlValue: "What it holds of the one chosen: its key, or one of its fields (a category's name).",
  fieldControlDisplay: "What each choice shows: its title, or one of its fields. Which ones and their order: where and sort, in the YAML.",
  fieldListValues: "Optional: the values it may hold, separated by commas. Then they are picked, not typed.",
  fieldListOf:
    "What the list holds: any values (as pipelines write them), text such as tags (one per line on the form, filtered by each), or entities of a type (picked on the form).",
  fieldUnique: "Each value once: a value typed again is dropped, the first spelling kept.",
  fieldCaseSensitive: "Home and home are different values, when saved, filtered and searched. Off: they are the same.",
  fieldCurrency: "The text field that holds its currency (EUR, USD). Totals are summed per currency.",
  newField: "A new field's name, as people read it (Due date); its acronym is made from it (due_date).",
  newFieldKind: "The new field's kind; it can be changed afterwards.",

  // Stages.
  stageField: "The field that holds where each entity is. It is a choice of the states below; pipelines and you move it along the arrows.",
  stateName: "A state's acronym: snake_case (in_review). Until the App is saved with it, renaming it renames it in its moves and on the pages.",
  stateNameSaved: "A state's acronym, as entities hold it. Saved, it never changes: rename the state by its title.",
  stateTitle: "The state's title, what people read on its pages and buttons. By default made from its acronym (in_review: In review). Renaming the state is changing this.",
  newState: "A new state's name, as people read it (In review); its acronym is made from it (in_review). Draw a move to it by dragging from another state.",
  moveFrom: "The state the move starts from.",
  moveTo: "The state the move goes to.",
  moveByMe: "You may make this move with a button on the entity's page.",
  moveByPipeline: "A pipeline may make this move when it saves the entity (data.save with a stage).",

  // Pages.
  pageMenu: "A tab at the top of the App. Off: reached only from the App's page and from links.",
  pageMenuLabel: "Its name on the tab; by default the type's name.",
  pageMenuIcon: "Its icon on the tab; by default the App's.",
  pageColumns:
    "The columns of the list, in order: move them with the arrows, add one from the list. At most 8. A field that points at another data item offers its fields too (Account › Bank): shown beside each row, and the list may be sorted and grouped by them.",
  pageDue: "A date column's badge: overdue, today, or in N days; not shown while the entity is as 'unless' says (paid).",
  pageDueDays: "How many days before the date the badge shows.",
  pageFilters:
    "Fields to filter the list by, each drawn by its field's control: a dropdown by default, or buttons, chips (several picked, any matching) or a date's calendar, as the field says.",
  pageSearch: "The fields the list's search box looks in.",
  pageSort: "The order of the list.",
  pageGroup: "Rows in groups by this field, each with its count and totals; a date by its month or year.",
  pageTotals: "Number and money fields summed in each group.",
  pageWhenTotal: "A total of only some entities of each group, e.g. Unpaid: the amount of those whose status is due.",
  pageMoves: "On each row, a button for each stage move you may make from where it is (Mark paid).",
  pageRemoved: "A Removed tab: the entities a pipeline's complete save no longer found.",
  pageLayout:
    "A table, a row each; or cards, each with its first image or file column large across its top and the other columns under it: small, medium or large (at most 14, 20 or 30rem wide).",
  pageSection: "A section of the entity's own page: its title and the fields under it.",
  pageViewFields: "The fields on the entity's own page, in order.",
  pageFormFields:
    "The fields you can change on the entity's form. What you set stays over what pipelines write, until you reset it; a field marked mine only you write.",
  pageAdd: "New on the list adds one by hand (its key and its form's fields), and its page deletes it. Pipelines still add and update them.",

  // Pipelines and their steps.
  pipelineName: "The pipeline's title: in the menu and on its runs. Other pipelines and buttons start it by its acronym, which a new title doesn't change.",
  pipelineApp: "The App whose types its steps save and read. Without one, it keeps nothing of an App.",
  allowedSites:
    "The sites its steps may read from (its policy's allowedDomains). A step reading another site asks to allow it on its card.",
  pipelineDescription: "What it does, in a sentence. The builder reads it when it changes the pipeline.",
  stepSearch: "Find a step by what it does or its type.",
  stepId: "The step's name. Later steps use what it gives as {{name.field}}; renaming it renames those too.",
  stepWhen: "Only when…: the step runs only when this has something (not empty, not false, not 0); else it is skipped.",
  stepForEach: "For each…: the step runs once for each item of this list; {{item}} is the one it is on.",
  stepOnError:
    "Go on with the others: an item that fails is recorded and skipped from there on, and the run ends done, saying which failed. Off: the first failure stops the run.",
  stepCredential:
    "One of your credentials that fits here: the step gets a slot for it, filled with your choice when you save. Its secret is never shown or kept in the pipeline.",
  stepInput: "An input of this step.",

  // Triggers.
  triggerKind: "What starts the pipeline: you by hand, a schedule, something that happens in Storm, or a call from the Internet.",
  scheduleTimes: "The times of day it starts, as 08:00, 18:30.",
  scheduleCron: "The schedule as a cron expression (minute hour day month weekday): what the days and times above write.",
  scheduleTz: "The time zone its times are in.",
  webhookCheck: "How a call proves it is from who you gave the address to: a signature over its body, or a token in its header.",
  eventOn: "Which happening in Storm starts it.",
  eventOption: "Only some of those happenings: leave it empty for all of them.",
  eventLabels: "Only emails with these labels, separated by commas.",
  eventSite: "Only recipes of this site.",
} as const;

export type HelpKey = keyof typeof HELP;
