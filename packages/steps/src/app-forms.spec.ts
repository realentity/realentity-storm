import { addedByHand, AppDefinitionSchema, canMove, checkEntity, checkFormValues, movesFrom, viewPageOf, listPageOf, type CompileResult } from "@realentity/storm-shared";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

const compiler = new PipelineCompiler(defaultCatalog());

const STAGES = {
  field: "status",
  initial: "new",
  states: ["new", "favorite", "applied", "interview", "rejected"],
  moves: [
    { from: "new", to: ["favorite", "applied", "rejected"] },
    { from: "favorite", to: ["applied", "rejected"] },
    { from: ["applied", "new"], to: ["interview", "rejected"], by: ["me", "pipeline"] },
  ],
};

const jobSearch = AppDefinitionSchema.parse({
  title: "job Search",
  types: {
    job: {
      key: "url",
      titleField: "title",
      stages: STAGES,
      fields: {
        url: { type: "url", required: true },
        title: { type: "text", required: true },
        contact: { type: "email" },
        favorite: { type: "yesno", mine: true },
        comments: { type: "longtext", mine: true },
        rating: { type: "number", mine: true },
      },
    },
    company: {
      mine: true,
      key: "name",
      fields: { name: { type: "text", required: true }, email: { type: "email" }, site: { type: "url" } },
    },
  },
  pages: [
    { form: "job", fields: ["comments", "favorite"] },
    { view: "job", actions: [{ label: "Apply", run: "job_submit", when: { status: "favorite" }, confirm: "Apply?" }] },
    { list: "job", actions: [{ label: "Check now", run: "job_search_collect" }] },
  ],
});

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

const inApp = (steps: object[], extra: object = {}) => ({ title: "P", app: "job_search", steps, ...extra });

// M32-U1
describe("forms, stages and buttons (M32)", () => {
  it("adds the stage as an enum of its states, and moves only as its moves say, by whom", () => {
    const job = jobSearch.types.job;
    expect(job.fields.status).toEqual({ type: "enum", values: STAGES.states, required: false, mine: false });
    const stages = job.stages!;
    expect(canMove(stages, "new", "favorite", "me")).toBe(true);
    expect(canMove(stages, "new", "favorite", "pipeline")).toBe(false);
    expect(canMove(stages, "applied", "interview", "pipeline")).toBe(true);
    expect(canMove(stages, "interview", "applied", "pipeline")).toBe(false);
    expect(movesFrom(stages, "new", "me")).toEqual(["favorite", "applied", "interview", "rejected"]);
    expect(movesFrom(stages, "rejected", "me")).toEqual([]);
    // Parsing a parsed App again (its JSON copy) gives the same App.
    expect(AppDefinitionSchema.parse(JSON.parse(JSON.stringify(jobSearch)))).toEqual(jobSearch);
  });

  it("refuses stages, forms and buttons that can't work", () => {
    const result = AppDefinitionSchema.safeParse({
      title: "Bad",
      types: {
        job: {
          key: "url",
          stages: { field: "url", initial: "draft", states: ["new", "new"], moves: [{ from: "old", to: ["gone"] }] },
          fields: { url: { type: "url" }, note: { type: "text", mine: true } },
        },
        mine: {
          mine: true,
          key: "name",
          stages: { field: "s", initial: "a", states: ["a", "b"], moves: [{ from: "a", to: ["b"], by: ["pipeline"] }] },
          fields: { name: { type: "text" } },
        },
      },
      pages: [
        { form: "job", fields: ["url", "nope"] },
        {
          view: "job",
          actions: [
            { label: "Go", run: "x", when: { nope: "a" } },
            { label: "Go", run: "y" },
          ],
        },
      ],
    });
    expect(result.error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([
      'types.job.stages.field: "url" is already a field: the stage gets its own',
      "types.job.stages.states: each state once",
      'types.job.stages.initial: "draft" is not one of the states',
      'types.job.stages.moves.0.from: "old" is not one of the states',
      'types.job.stages.moves.0.to.0: "gone" is not one of the states',
      "types.mine.stages.moves.0.by: pipelines don't write a type of mine",
      "pages.0.fields.0: job.url is its stage: it moves by its buttons, not on the form",
      'pages.0.fields.1: job has no field "nope"',
      'pages.1.actions.0.when.nope: job has no field "nope"',
      'pages.1.actions.1.label: "Go" is used by an earlier button',
    ]);
  });

  it("puts fields of mine on the form, the key of a type of mine off it, and checks each value as its kind", () => {
    expect(viewPageOf(jobSearch, "job").form.map((f) => f.field)).toEqual(["comments", "favorite"]);
    expect(viewPageOf(jobSearch, "company").form.map((f) => f.field)).toEqual(["email", "site"]);
    expect(listPageOf(jobSearch, "company").create?.map((f) => f.field)).toEqual(["name", "email", "site"]);
    expect(listPageOf(jobSearch, "job").create).toBeNull();
    expect(
      checkFormValues(jobSearch.types.job, ["comments", "favorite", "rating"], { favorite: "yes", rating: "4", comments: "" }),
    ).toEqual({
      values: { favorite: true, rating: 4, comments: null },
      problems: [],
    });
    expect(checkFormValues(jobSearch.types.job, ["rating"], { rating: "a lot", title: "x" }).problems).toEqual([
      { field: "rating", message: "isn't a number" },
      { field: "title", message: "isn't on this form" },
    ]);
  });

  describe("pipelines", () => {
    it("never write a type of mine, nor a stage only the user moves", () => {
      expect(
        errorsOf(
          compiler.compile(
            inApp([
              { id: "read", type: "data.read", with: { type: "job" } },
              { id: "save", type: "data.save", with: { items: "{{read.items}}", type: "company" } },
              { id: "back", type: "data.save", with: { items: "{{read.items}}", type: "job" } },
            ]),
            {
              app: AppDefinitionSchema.parse({
                ...jobSearch,
                types: {
                  ...jobSearch.types,
                  job: {
                    ...jobSearch.types.job,
                    stages: { ...STAGES, moves: [{ from: "new", to: ["applied"] }] },
                    fields: Object.fromEntries(Object.entries(jobSearch.types.job.fields).filter(([n]) => n !== "status")),
                  },
                },
              }),
            },
          ),
        ),
      ).toEqual([
        "steps[1].with.type: company is a type of mine: pipelines read it, only the user writes it",
        "steps[2].with.items: job.favorite is mine: a pipeline can't write it",
        "steps[2].with.items: job.comments is mine: a pipeline can't write it",
        "steps[2].with.items: job.rating is mine: a pipeline can't write it",
        "steps[2].with.items: job.status is moved only by the user: no move of it is by: [pipeline]",
      ]);
    });

    it("start on a move into a stage, or on an entity's button, typed by the type", () => {
      ok(
        compiler.compile(
          inApp(
            [
              {
                id: "tell",
                type: "notify.telegram",
                with: { text: "{{trigger.item.title}}: {{trigger.stage.from}} → {{trigger.item.status}}" },
              },
            ],
            {
              trigger: { on: "entity.changed", type: "job", stage: "interview" },
            },
          ),
          { app: jobSearch },
        ),
      );
      ok(
        compiler.compile(
          inApp([{ id: "tell", type: "notify.telegram", with: { text: "{{trigger.action}}: {{trigger.item.comments}}" } }], {
            trigger: { on: "entity.action", type: "job" },
          }),
          {
            app: jobSearch,
          },
        ),
      );
      expect(
        errorsOf(
          compiler.compile(
            inApp([{ id: "tell", type: "notify.telegram", with: { text: "{{trigger.item.nope}}" } }], {
              trigger: { on: "entity.action", type: "job" },
            }),
            {
              app: jobSearch,
            },
          ),
        ),
      ).toEqual([
        'steps[0].with.text: {{trigger.item.nope}}: "item" has no field "nope" (fields: url, title, contact, favorite, comments, rating, status)',
      ]);
      expect(
        errorsOf(
          compiler.compile(
            inApp([{ id: "tell", type: "notify.telegram", with: { text: "x" } }], {
              trigger: { on: "entity.changed", type: "job", stage: "hired" },
            }),
            { app: jobSearch },
          ),
        ),
      ).toEqual(['trigger.stage: "hired" is not a state of job (states: new, favorite, applied, interview, rejected)']);
      expect(
        errorsOf(
          compiler.compile(
            inApp([{ id: "tell", type: "notify.telegram", with: { text: "x" } }], {
              trigger: { on: "entity.changed", type: "company", stage: "a" },
            }),
            { app: jobSearch },
          ),
        ),
      ).toEqual(["trigger.stage: company has no stages"]);
    });

    // M32-S1: a target from what the user entered, an entity of a type of mine; M59-T5: or a field of one pipelines
    // write, as a target from data (approved once in Storm, then known to the App)
    it("take a target from an entity of a type of mine, or from a field of one pipelines write as a target from data", () => {
      const mail = (to: string) => ({
        id: "mail",
        type: "email.send",
        forEach: "{{read.items}}",
        with: { to, subject: "Hi", body: "Hello" },
      });
      ok(
        compiler.compile(inApp([{ id: "read", type: "data.read", with: { type: "company" } }, mail("{{item.email}}")]), { app: jobSearch }),
      );
      const fromData = compiler.compile(inApp([{ id: "read", type: "data.read", with: { type: "job" } }, mail("{{item.contact}}")]), { app: jobSearch });
      ok(fromData);
      expect(fromData.ok && fromData.policy.provenance).toEqual([{ stepId: "mail", field: "to", kind: "recipient", source: "item.contact", data: "job" }]);
      // Not over data.read's items: a data.mapTo's are what was just read, not data the App keeps.
      const mapped = {
        id: "shape",
        type: "data.mapTo",
        with: { items: [{ link: "https://jobs.example.com/1", title: "Dev", mail: "hr@example.com" }], type: "job", fields: { url: "link", title: "title", contact: "mail" } },
      };
      expect(errorsOf(compiler.compile(inApp([mapped, { ...mail("{{item.contact}}"), forEach: "{{shape.items}}" }]), { app: jobSearch }))).toEqual([
        "steps[1].with.to: {{item.contact}} can't be a target: job is written by pipelines, from what pages, feeds or emails said; only a field of it ({{item.<field>}} over data.read's items), approved at the gate in Storm, or a type of mine can be",
      ]);
      const send = (to: string, type: string) =>
        compiler.compile(
          inApp([{ id: "mail", type: "email.send", with: { to, subject: "Hi", body: "Hello" } }], {
            trigger: { on: "entity.action", type },
          }),
          { app: jobSearch },
        );
      ok(send("{{trigger.item.email}}", "company"));
      const triggered = send("{{trigger.item.contact}}", "job");
      ok(triggered);
      expect(triggered.ok && triggered.policy.provenance).toEqual([{ stepId: "mail", field: "to", kind: "recipient", source: "trigger.item.contact", data: "job" }]);
      // What it was before isn't the item now: never a target.
      const before = compiler.compile(
        inApp([{ id: "mail", type: "email.send", with: { to: "{{trigger.before.contact}}", subject: "Hi", body: "Hello" } }], {
          trigger: { on: "entity.changed", type: "job" },
        }),
        { app: jobSearch },
      );
      expect(errorsOf(before)).toEqual([
        "steps[0].with.to: {{trigger.before.contact}} can't be a target: a data item holds what a pipeline read from pages, feeds or emails (only a field of it, {{trigger.item.<field>}}, approved at the gate in Storm, or a type of mine can be)",
      ]);
      // A type of mine's is checked by its source as before: not a target from data.
      const mine = send("{{trigger.item.email}}", "company");
      expect(mine.ok && mine.policy.provenance).toEqual([{ stepId: "mail", field: "to", kind: "recipient", source: "trigger.item.email" }]);
    });
  });
});

// M45-U1, M45-S1
describe("entities kept by me and pipelines together (M45)", () => {
  const tasks = AppDefinitionSchema.parse({
    title: "Tasks",
    types: {
      task: {
        key: "title",
        stages: { field: "state", initial: "open", states: ["open", "done"], moves: [{ from: "open", to: ["done"], by: ["me", "pipeline"] }] },
        fields: {
          title: { type: "text", required: true },
          due: { type: "date" },
          owner: { type: "email" },
          note: { type: "longtext", mine: true },
        },
      },
    },
    pages: [
      { list: "task", add: true },
      { form: "task", fields: ["due", "owner", "note"] },
    ],
  });

  it("adds by hand on the key and the form's fields, and edits any field but the key and the stage", () => {
    expect(addedByHand(tasks, "task")).toBe(true);
    expect(addedByHand(jobSearch, "job")).toBe(false);
    expect(addedByHand(jobSearch, "company")).toBe(true);
    expect(listPageOf(tasks, "task").create?.map((f) => f.field)).toEqual(["title", "due", "owner", "note"]);
    expect(viewPageOf(tasks, "task").form.map((f) => f.field)).toEqual(["due", "owner", "note"]);
    expect(viewPageOf(tasks, "task").remove).toBe(true);
    expect(viewPageOf(jobSearch, "job").remove).toBe(false);
  });

  it("refuses adding by hand without a required field on the form, and the stage on a form", () => {
    const result = AppDefinitionSchema.safeParse({
      ...tasks,
      types: { task: { ...tasks.types.task, fields: { ...tasks.types.task.fields, project: { type: "text", required: true } } } },
      pages: [
        { list: "task", add: true },
        { form: "task", fields: ["due", "state"] },
      ],
    });
    expect(result.error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([
      "pages.0.add: task.project is required: put it on task's form to add one by hand",
      "pages.1.fields.1: task.state is its stage: it moves by its buttons, not on the form",
    ]);
  });

  it("refuses a complete save of a type added by hand, and takes a target from it only as a target from data (M59-T5)", () => {
    const save = (complete: boolean) =>
      compiler.compile(
        {
          title: "P",
          app: "tasks",
          steps: [
            { id: "save", type: "data.save", with: { items: [{ title: "Renew the passport" }], type: "task", complete } },
          ],
        },
        { app: tasks },
      );
    ok(save(false));
    expect(errorsOf(save(true))).toEqual([
      "steps[0].with.complete: task is added by hand too: a pipeline's list isn't the whole of it, so it can't be complete",
    ]);
    const mail = compiler.compile(
      {
        title: "P",
        app: "tasks",
        steps: [
          { id: "read", type: "data.read", with: { type: "task" } },
          { id: "mail", type: "email.send", forEach: "{{read.items}}", with: { to: "{{item.owner}}", subject: "Due", body: "Hi" } },
        ],
      },
      { app: tasks },
    );
    ok(mail);
    expect(mail.ok && mail.policy.provenance).toEqual([{ stepId: "mail", field: "to", kind: "recipient", source: "item.owner", data: "task" }]);
  });
});

// M46-U1: a file or an image is held as a reference; a pipeline gives one file.keep kept
describe("files and images (M46)", () => {
  const papers = AppDefinitionSchema.parse({
    title: "Papers",
    types: { paper: { key: "title", fields: { title: { type: "text", required: true }, scan: { type: "image" }, receipt: { type: "file" } } } },
    pages: [{ list: "paper", add: true }, { form: "paper", fields: ["scan", "receipt"] }],
  });
  const id = "1b671a64-40d5-491e-99b0-da01e8a64ba1";

  it("takes an uploaded file's id on the form, nothing else", () => {
    expect(checkFormValues(papers.types.paper, ["scan", "receipt"], { scan: id, receipt: { id: id.toUpperCase() } })).toEqual({
      values: { scan: { id }, receipt: { id } },
      problems: [],
    });
    expect(checkFormValues(papers.types.paper, ["scan"], { scan: "https://example.org/a.png" }).problems).toEqual([
      { field: "scan", message: "isn't an uploaded file" },
    ]);
  });

  it("takes a file's reference from what a pipeline saves (the worker attaches it), nothing else", () => {
    expect(checkEntity(papers.types.paper, { title: "Oven", scan: { id, name: "a.jpg", mime: "image/jpeg", size: 1 }, receipt: "https://example.org/r.pdf" })).toEqual({
      value: { title: "Oven", scan: { id } },
      key: "Oven",
      problems: ["receipt isn't an uploaded file"],
      rejected: false,
    });
  });

  it("compiles a receipt by email kept as a Paper's file, and its photo read by the model (docs/capabilities.md)", () => {
    ok(
      compiler.compile(
        {
          title: "Receipts",
          app: "papers",
          trigger: { schedule: "0 8 * * *" },
          steps: [
            { id: "receipts", type: "email.fetch", with: { mailbox: "INBOX" } },
            { id: "keep", type: "file.keep", forEach: "{{receipts.messages}}", with: { type: "paper", field: "receipt", message: "{{item}}" } },
            { id: "save", type: "data.save", forEach: "{{receipts.messages}}", with: { type: "paper", items: [{ title: "{{item.subject}}", receipt: "{{keep.first}}" }] } },
          ],
        },
        { app: papers },
      ),
    );
    ok(
      compiler.compile(
        {
          title: "Read a paper",
          app: "papers",
          trigger: { on: "entity.changed", type: "paper" },
          steps: [{ id: "read", type: "llm.extract", with: { files: ["{{trigger.item.scan}}"], fields: { merchant: "the shop" } } }],
        },
        { app: papers },
      ),
    );
  });

  it("keeps a file only into a file field of the App's types that pipelines write", () => {
    const keep = (type: string, field: string, app = papers) =>
      compiler.compile({ title: "P", app: "papers", steps: [{ id: "keep", type: "file.keep", with: { type, field, artifact: id } }] }, { app });
    ok(keep("paper", "scan"));
    expect(errorsOf(keep("paper", "title"))).toEqual(["steps[0].with.field: paper.title isn't a file or an image (those: scan, receipt)"]);
    expect(errorsOf(keep("note", "scan"))).toEqual(['steps[0].with.type: "Papers" has no type "note" (types: paper)']);
    const mine = AppDefinitionSchema.parse({ ...papers, types: { paper: { ...papers.types.paper, fields: { ...papers.types.paper.fields, scan: { type: "image", mine: true } } } } });
    expect(errorsOf(keep("paper", "scan", mine))).toEqual(["steps[0].with.field: paper.scan is mine: a pipeline can't write it"]);
    expect(errorsOf(compiler.compile({ title: "P", steps: [{ id: "keep", type: "file.keep", with: { type: "paper", field: "scan", artifact: id } }] }))).toEqual([
      "steps[0].with.type: files belong to an App: say which with `app:` at the top of the pipeline",
    ]);
  });
});

// M48: a key Storm makes
describe("auto keys (M48)", () => {
  const todo = AppDefinitionSchema.parse({
    title: "Todo",
    types: { task: { key: "id", titleField: "title", fields: { id: { type: "text", auto: true }, title: { type: "text", required: true } } } },
    pages: [{ list: "task", add: true }, { form: "task", fields: ["title"] }],
  });

  it("isn't asked for on the form, and is made for a pipeline's new item without it", () => {
    expect(listPageOf(todo, "task").create?.map((f) => f.field)).toEqual(["title"]);
    const made = checkEntity(todo.types.task, { title: "Water the plants" });
    expect(made).toMatchObject({ rejected: false, problems: [] });
    expect(made.key).toMatch(/^[a-z0-9]{12}$/);
    expect(checkEntity(todo.types.task, { id: "t1", title: "Water the plants" }).key).toBe("t1");
  });

  it("is only the key, and text", () => {
    const issues = (fields: object, key = "id") =>
      AppDefinitionSchema.safeParse({ title: "Bad", types: { task: { key, fields } } }).error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    expect(issues({ id: { type: "number", auto: true } })).toEqual(["types.task.fields.id.auto: a key Storm makes is text"]);
    expect(issues({ id: { type: "text" }, title: { type: "text", auto: true } })).toEqual(["types.task.fields.title.auto: only the key is made by Storm"]);
  });
});
