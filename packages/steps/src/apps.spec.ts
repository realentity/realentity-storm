import { exampleYaml } from "@realentity/storm-shared/example-files";
import { AppDefinitionSchema, checkEntity, mapItems, type AppDefinition, type CompileResult } from "@realentity/storm-shared";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { diffApps } from "./app-diff";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";
import { draftMapping, draftType } from "./draft-type";

const compiler = new PipelineCompiler(defaultCatalog());

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

const jobSearch: AppDefinition = AppDefinitionSchema.parse({
  title: "Job Search",
  icon: "briefcase",
  types: {
    job: {
      key: "url",
      titleField: "position",
      fields: {
        url: { type: "url", required: true },
        position: { type: "text", required: true },
        company: { type: "text" },
        salary: { type: "money", currency: "salary_currency" },
        salary_currency: { type: "text" },
        tech: { type: "list" },
        posted: { type: "date" },
        favorite: { type: "yesno", mine: true },
      },
    },
  },
});

const fetch = { id: "feed", type: "http.fetch", with: { url: "https://jobs.example.com/feed" } };
const policy = { allowedDomains: ["jobs.example.com"] };
const inApp = (steps: object[], extra: object = {}) => ({ title: "Jobs", app: "job_search", policy, steps, ...extra });

describe("Apps (M30)", () => {
  describe("an App's definition", () => {
    it("fills in its defaults", () => {
      expect(jobSearch.types.job?.fields.url).toEqual({ type: "url", required: true, mine: false });
      expect(jobSearch.icon).toBe("briefcase");
    });

    it("refuses a key, title, enum, currency or field of mine that can't work", () => {
      const result = AppDefinitionSchema.safeParse({
        title: "Bad",
        types: {
          Job: { key: "url", fields: { url: { type: "url" } } },
          job: {
            key: "missing",
            titleField: "nope",
            fields: {
              status: { type: "enum" },
              kind: { type: "text", values: ["a"] },
              salary: { type: "money", currency: "posted" },
              posted: { type: "date" },
              note: { type: "text", mine: true, required: true },
              company: { type: "text" },
              "company.name": { type: "text" },
            },
          },
          flag: { key: "done", fields: { done: { type: "yesno" } } },
        },
      });
      expect(result.success).toBe(false);
      const messages = result.error!.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
      expect(messages).toEqual(
        expect.arrayContaining([
          "types.Job: Invalid key in record",
          'types.job.key: "missing" is not one of the fields',
          'types.job.titleField: "nope" is not one of the fields',
          "types.job.fields.status.values: an enum needs its values",
          "types.job.fields.kind.values: only an enum or a list of text has values",
          'types.job.fields.salary.currency: "posted" is not a text field of this type',
          'types.job.fields.company: "company" can\'t be a field and hold fields too',
          "types.flag.key: a key is text, a url, an email or a number, not yesno",
        ]),
      );
    });

    // M47: a monitor's address is mine and required: its type is added by hand, so the form asks for it
    it("takes a required field of mine only on a type added by hand", () => {
      const app = (add: boolean) =>
        AppDefinitionSchema.safeParse({
          title: "Ops",
          types: { monitor: { key: "name", fields: { name: { type: "text", required: true }, address: { type: "text", mine: true, required: true } } } },
          pages: [{ list: "monitor", add }],
        });
      expect(app(true).success).toBe(true);
      expect(app(false).error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([
        "types.monitor.fields.address.required: a field of mine can't be required unless its type is added by hand (add: true on its list): pipelines write the data item first",
      ]);
    });
  });

  describe("checking an entity", () => {
    const job = jobSearch.types.job;

    it("reads each field as its kind and keeps what the type doesn't name", () => {
      const checked = checkEntity(job, {
        url: "https://jobs.example.com/1",
        position: " Backend developer ",
        salary: "4 500",
        posted: "2026-11-03T09:00:00Z",
        tech: ["node"],
        remote: true,
      });
      expect(checked).toEqual({
        key: "https://jobs.example.com/1",
        value: {
          url: "https://jobs.example.com/1",
          position: "Backend developer",
          salary: 4500,
          posted: "2026-11-03",
          tech: ["node"],
          remote: true,
        },
        problems: [],
        rejected: false,
      });
    });

    it("leaves out a wrong field, never takes a field of mine, and rejects a missing required one", () => {
      expect(checkEntity(job, { url: "https://jobs.example.com/2", position: "QA", salary: "a lot", favorite: true })).toEqual({
        key: "https://jobs.example.com/2",
        value: { url: "https://jobs.example.com/2", position: "QA" },
        problems: ["salary isn't a number", "favorite is mine: a pipeline can't set it"],
        rejected: false,
      });
      expect(checkEntity(job, { url: "javascript:alert(1)", position: "QA" })).toMatchObject({
        key: null,
        problems: ["url isn't an http(s) address"],
        rejected: true,
      });
      expect(checkEntity(job, { url: "https://jobs.example.com/3" })).toMatchObject({ problems: ["position is missing"], rejected: true });
    });
  });

  describe("pipelines in an App", () => {
    it("types data.save and data.read by the App's types", () => {
      const compiled = ok(
        compiler.compile(
          inApp([
            fetch,
            { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "job", fields: ["salary"] } },
            {
              id: "best",
              type: "data.read",
              with: { type: "job", where: [{ field: "favorite", op: "eq", value: true }], sort: "-salary", limit: 5 },
            },
            {
              id: "tell",
              type: "notify.telegram",
              forEach: "{{best.items}}",
              with: { text: "{{item.position}} at {{item.company}}: {{item.salary}}" },
            },
          ]),
          { app: jobSearch },
        ),
      );
      expect(compiled.definition.app).toBe("job_search");
    });

    // M74-T4b2: a field is named by its acronym; its camelCase spelling is no field (only data.save's items read it so)
    it("checks the fields steps name by their acronyms: salary_currency, never salaryCurrency", () => {
      const steps = (field: string) =>
        inApp([
          fetch,
          { id: "save", type: "data.save", with: { items: "{{feed.items}}", type: "job", fields: [field] } },
          { id: "read", type: "data.read", with: { type: "job", where: [{ field, op: "eq", value: "EUR" }], sort: `-${field}` } },
          { id: "tell", type: "notify.telegram", forEach: "{{read.items}}", with: { text: `{{item.${field}}}` } },
        ]);
      ok(compiler.compile(steps("salary_currency"), { app: jobSearch }));
      const errors = errorsOf(compiler.compile(steps("salaryCurrency"), { app: jobSearch }));
      expect(errors).toEqual(
        expect.arrayContaining([
          'steps[2].with.where[0].field: job has no field "salaryCurrency" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
          'steps[3].with.text: {{item.salaryCurrency}}: the item has no field "salaryCurrency" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
        ]),
      );
      expect(errors.some((e) => e.startsWith("steps[1].with.fields"))).toBe(true);
      expect(errors.some((e) => e.startsWith("steps[2].with.sort"))).toBe(true);
    });

    it("refuses an unknown App, type or field, and a pipeline outside any App", () => {
      expect(errorsOf(compiler.compile(inApp([{ id: "read", type: "data.read", with: { type: "job" } }])))).toEqual([
        'app: there is no App "job_search" (by its acronym)',
      ]);
      expect(
        errorsOf(
          compiler.compile(
            inApp([
              { id: "read", type: "data.read", with: { type: "jobs", sort: "-salery" } },
              {
                id: "best",
                type: "data.read",
                with: { type: "job", where: [{ field: "salery", op: "gt", value: 1 }], sort: "-@firstSeen" },
              },
              { id: "tell", type: "notify.telegram", forEach: "{{best.items}}", with: { text: "{{item.salery}}" } },
            ]),
            { app: jobSearch },
          ),
        ),
      ).toEqual([
        'steps[0].with.type: "Job Search" has no type "jobs" (types: job)',
        'steps[1].with.where[0].field: job has no field "salery" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
        'steps[2].with.text: {{item.salery}}: the item has no field "salery" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
      ]);
      expect(errorsOf(compiler.compile({ title: "Loose", steps: [{ id: "read", type: "data.read", with: { type: "job" } }] }))).toEqual([
        "steps[0].with.type: data types belong to an App: say which with `app:` at the top of the pipeline",
      ]);
    });

    it("M30-S1: names fields as they are, never through a reference", () => {
      expect(
        errorsOf(
          compiler.compile(
            inApp([
              fetch,
              {
                id: "read",
                type: "data.read",
                with: { type: "job", where: [{ field: "{{feed.text}}", op: "eq", value: "{{feed.text}}" }], sort: "{{feed.text}}" },
              },
            ]),
            { app: jobSearch },
          ),
        ),
      ).toEqual([
        "steps[1].with.where[0].field: names a field of the type as it is, not through a reference",
        "steps[1].with.sort: names a field of the type as it is, not through a reference",
      ]);
    });

    it("never lets a pipeline write a field of mine, or pick the key", () => {
      expect(
        errorsOf(
          compiler.compile(
            inApp([
              { id: "read", type: "data.read", with: { type: "job" } },
              { id: "save", type: "data.save", with: { items: "{{read.items}}", type: "job", key: "position", collection: "jobs" } },
            ]),
            { app: jobSearch },
          ),
        ),
      ).toEqual([
        // M77-T4: retired, each with what to write instead.
        "steps[1].with.key: no longer a parameter of data.save: an item's key is its type's (key: in the App's type)",
        "steps[1].with.collection: no longer a parameter of data.save: collections are retired: save into a type of the pipeline's App (type: <its type>)",
        "steps[1].with.items: job.favorite is mine: a pipeline can't write it",
      ]);
    });

    it("types entity.changed by its type, and never takes a target from it", () => {
      const trigger = { on: "entity.changed", type: "job", field: "salary" };
      ok(
        compiler.compile(
          inApp(
            [
              {
                id: "tell",
                type: "notify.telegram",
                with: { text: "{{trigger.item.position}}: {{trigger.before.salary}} → {{trigger.item.salary}}" },
              },
            ],
            { trigger },
          ),
          { app: jobSearch },
        ),
      );
      expect(
        errorsOf(
          compiler.compile(
            inApp(
              [
                { id: "tell", type: "notify.telegram", with: { text: "{{trigger.item.salery}}" } },
                { id: "mail", type: "email.send", with: { to: "{{trigger.item.company}}", subject: "Hi", body: "Hello" } },
              ],
              { trigger: { on: "entity.changed", type: "job", field: "salery" } },
            ),
            { app: jobSearch },
          ),
        ),
      ).toEqual([
        'trigger.field: job has no field "salery" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
        'steps[0].with.text: {{trigger.item.salery}}: "item" has no field "salery" (fields: url, position, company, salary, salary_currency, tech, posted, favorite)',
        "steps[1].with.to: {{trigger.item.company}} can't be a target: a data item holds what a pipeline read from pages, feeds or emails (only a type of mine can be)",
      ]);
      expect(
        errorsOf(compiler.compile({ title: "Loose", trigger, steps: [{ id: "tell", type: "notify.telegram", with: { text: "hi" } }] })),
      ).toEqual(["trigger.type: entity.changed is about a type of the pipeline's App: say which with `app:`"]);
    });
  });

  // M71-T4: llm.score learns from any items it's given, the form steps fill a form for any entity: no App type in either
  it("llm.score's examples and the form steps' about fit any App", () => {
    const hiring = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/hiring.yaml")));
    const tenders = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/tenders.yaml")));
    ok(
      compiler.compile(
        {
          title: "Score",
          app: "hiring",
          steps: [
            { id: "read", type: "data.read", with: { type: "candidate", stageDates: true } },
            { id: "score", type: "llm.score", with: { items: "{{read.items}}", against: "A backend developer", examples: "{{read.items}}" } },
          ],
        },
        { app: hiring },
      ),
    );
    ok(compiler.compile({ title: "Score", steps: [{ id: "score", type: "llm.score", with: { items: [], against: "x", examples: [{ title: "a", outcome: "interview" }] } }] }));
    const form = (input: Record<string, unknown>) => ({
      title: "Apply",
      app: "tenders",
      policy: { allowedDomains: ["tenders.example"] },
      steps: [
        { id: "read", type: "data.read", with: { type: "tender" } },
        { id: "form", type: "browser.mapForm", forEach: "{{read.items}}", with: { url: "{{item.url}}", ...input } },
      ],
    });
    ok(compiler.compile(form({ about: "{{item}}", document: "company_profile" }), { app: tenders }));
    expect(errorsOf(compiler.compile(form({ job: "{{item}}" }), { app: tenders }))).toEqual([expect.stringContaining("steps[1].with")]);
  });

  // M71-T4: data.read's stageDates: "@stages.<state>" to sort and filter on, only with it and only a state of the type
  it("takes @stages.<state> in data.read's sort and where only with stageDates", () => {
    const jobSearch = AppDefinitionSchema.parse(parseYaml(exampleYaml("apps/job-search.yaml")));
    const read = (input: Record<string, unknown>) => ({ title: "Read", app: "job_search", steps: [{ id: "read", type: "data.read", with: { type: "job", ...input } }] });
    ok(compiler.compile(read({ stageDates: true, sort: "-@stages.applied", where: [{ field: "@stages.interview", op: "lt", value: "2026-11-01" }] }), { app: jobSearch }));
    expect(errorsOf(compiler.compile(read({ sort: "-@stages.applied" }), { app: jobSearch }))).toEqual(["steps[0].with.sort: @stages.applied needs stageDates: true"]);
    expect(errorsOf(compiler.compile(read({ stageDates: true, where: [{ field: "@stages.hired", op: "lt", value: "x" }] }), { app: jobSearch }))).toEqual([
      'steps[0].with.where[0].field: "hired" is not a state of job (states: new, shortlisted, skipped, prepared, applied, responded, interview, offer, rejected)',
    ]);
  });

  // M66-I1: another App's type through `uses:`: read only, only its declared fields, never a target
  describe("a use of another App's type (M66)", () => {
    const report = AppDefinitionSchema.parse(
      parseYaml(`
title: Report
types:
  expense:
    key: id
    fields: { id: { type: text }, total: { type: money } }
uses:
  bill:
    from: { app: bills, type: bill }
    fields: [issuer, amount, due_date, contact.email]
`),
    );
    const pipeline = (steps: object[]) => ({ title: "Report · Month", app: "report", steps });
    const read = (extra: object = {}) => ({ id: "bills", type: "data.read", with: { type: "bill", ...extra } });

    it("reads it with data.read: its declared fields in where, sort and the items", () => {
      const result = ok(
        compiler.compile(
          pipeline([
            read({ where: [{ field: "amount", op: "gt", value: 0 }], sort: "-due_date" }),
            { id: "sum", type: "data.map", with: { from: "{{bills.items}}", expression: "$sum(amount)" } },
            { id: "each", type: "data.map", forEach: "{{bills.items}}", with: { from: "{{item.contact.email}}", expression: "$" } },
          ]),
          { app: report },
        ),
      );
      expect(result.definition.steps.map((s) => s.type)).toEqual(["data.read", "data.map", "data.map"]);
      ok(compiler.compile(pipeline([read({ sort: "@firstSeen" })]), { app: report }));
    });

    it("refuses a field it doesn't name, writing it, deduplicating against it, and an unknown name", () => {
      const why = "bill reads only the fields its use names (issuer, amount, due_date, contact.email)";
      expect(errorsOf(compiler.compile(pipeline([read({ where: [{ field: "note", op: "eq", value: "x" }], sort: "vat" })]), { app: report }))).toEqual([
        `steps[0].with.where[0].field: ${why}: add "note" there to use it`,
        `steps[0].with.sort: ${why}: add "vat" there to use it`,
      ]);
      const each = { id: "x", type: "data.map", forEach: "{{bills.items}}", with: { from: "{{item.note}}", expression: "$" } };
      expect(errorsOf(compiler.compile(pipeline([read(), each]), { app: report }))).toEqual([
        expect.stringMatching(/^steps\[1\]\.with\.from: \{\{item\.note\}\}: .*has no field "note"/),
      ]);
      expect(errorsOf(compiler.compile(pipeline([{ id: "save", type: "data.save", with: { type: "bill", items: [] } }]), { app: report }))).toEqual([
        "steps[0].with.type: bill is bills › bill (uses:): this App only reads it, with data.read",
      ]);
      expect(
        errorsOf(compiler.compile(pipeline([{ id: "d", type: "data.dedupe", with: { from: [], key: "issuer", againstType: "bill" } }]), { app: report })),
      ).toEqual(["steps[0].with.againstType: bill is bills › bill (uses:): this App only reads it, with data.read"]);
      expect(errorsOf(compiler.compile(pipeline([read({ type: "bills" })]), { app: report }))).toEqual([
        'steps[0].with.type: "Report" has no type "bills" (types: expense; uses: bill)',
      ]);
      const name = { id: "name", type: "data.map", with: { from: "amount", expression: "$" } };
      expect(errorsOf(compiler.compile(pipeline([name, read({ where: [{ field: "{{name.value}}", op: "eq", value: 1 }] })]), { app: report }))).toEqual([
        "steps[1].with.where[0].field: names a field of the type as it is, not through a reference",
      ]);
    });

    it("isn't watched: an entity trigger on a use is about a type of the App's own", () => {
      const watch = { title: "Report · Paid", app: "report", trigger: { on: "entity.changed", type: "bill" }, steps: [{ id: "tell", type: "notify.telegram", with: { text: "x" } }] };
      expect(errorsOf(compiler.compile(watch, { app: report }))).toEqual(['trigger.type: "Report" has no type "bill" (types: expense)']);
    });

    it("an App's changes name a use added, changed or removed", () => {
      const without = AppDefinitionSchema.parse({ ...report, uses: undefined });
      const changed = AppDefinitionSchema.parse({ ...report, uses: { bill: { ...report.uses!.bill, fields: ["issuer"] } } });
      expect(diffApps(without, report)).toEqual(["use bill added (bills › bill)"]);
      expect(diffApps(report, changed)).toEqual(["use bill changed"]);
      expect(diffApps(report, without)).toEqual(["use bill removed"]);
    });

    it("its fields are never a recipient or a check's address", () => {
      const send = {
        id: "send",
        type: "email.send",
        forEach: "{{bills.items}}",
        with: { to: "{{item.contact.email}}", subject: "Paid?", body: "Is it paid?" },
      };
      expect(errorsOf(compiler.compile(pipeline([read(), send]), { app: report }))).toEqual([
        "steps[1].with.to: {{item.contact.email}} can't be a target: bill comes from another App (uses:); only a field its use lists under mine: ({{item.<field>}} over its items) can be",
      ]);
      const check = { id: "check", type: "http.check", forEach: "{{bills.items}}", with: { url: "{{item.issuer}}" } };
      expect(errorsOf(compiler.compile(pipeline([read(), check]), { app: report }))).toEqual([
        expect.stringMatching(/^steps\[1\]\.with\.url: \{\{item\.issuer\}\} isn't a field of mine/),
      ]);
    });

    // M66-T6: a use's fields of mine there may be targets here
    it("a field its use lists under mine: is a recipient or a check's address over its items; the others aren't", () => {
      const mine = AppDefinitionSchema.parse({ ...report, uses: { bill: { ...report.uses!.bill, mine: ["contact.email", "issuer"] } } });
      const send = { id: "send", type: "email.send", forEach: "{{bills.items}}", with: { to: "{{item.contact.email}}", subject: "Paid?", body: "Is it paid?" } };
      const result = ok(compiler.compile(pipeline([read(), send]), { app: mine }));
      expect(result.policy.provenance).toEqual([expect.objectContaining({ stepId: "send", field: "to", kind: "recipient", source: "item.contact.email" })]);
      ok(compiler.compile(pipeline([read(), { id: "check", type: "http.check", forEach: "{{bills.items}}", with: { url: "{{item.issuer}}" } }]), { app: mine }));

      // Not listed under mine:, or not one item's field over its items: still not.
      const other = { ...send, with: { ...send.with, to: "{{item.due_date}}" } };
      expect(errorsOf(compiler.compile(pipeline([read(), other]), { app: mine }))).toEqual([
        "steps[1].with.to: {{item.due_date}} can't be a target: bill comes from another App (uses:); only a field its use lists under mine: ({{item.<field>}} over its items) can be",
      ]);
      const whole = { id: "send", type: "email.send", with: { to: "{{bills.items}}", subject: "Paid?", body: "Is it paid?" } };
      expect(errorsOf(compiler.compile(pipeline([read(), whole]), { app: mine }))).toEqual(expect.arrayContaining([expect.stringMatching(/^steps\[1\]\.with\.to: \{\{bills\.items\}\} can't be a target/)]));
      const counted = { id: "check", type: "http.check", forEach: "{{bills.count}}", with: { url: "{{item.issuer}}" } };
      expect(errorsOf(compiler.compile(pipeline([read(), counted]), { app: mine }))).toEqual(expect.arrayContaining([expect.stringMatching(/\{\{item\.issuer\}\} isn't a field of mine/)]));
    });

    it("mine: names only fields the use reads", () => {
      const result = AppDefinitionSchema.safeParse({ ...report, uses: { bill: { ...report.uses!.bill, mine: ["phone"] } } });
      expect(result.error?.issues.map((i) => `${i.path.join(".")}: ${i.message}`)).toEqual([
        'uses.bill.mine.0: "phone" isn\'t one of its fields (issuer, amount, due_date, contact.email)',
      ]);
    });
  });

  describe("a draft type from samples (M30-U2)", () => {
    it("an API's JSON: kinds from values, nested objects as dotted fields, money from amount and currency", () => {
      const items = [1, 2, 3].map((n) => ({
        id: `job-${n}`,
        title: `Developer ${n}`,
        url: `https://jobs.example.com/${n}`,
        posted: `2026-11-0${n}`,
        updated: `2026-11-0${n}T10:00:00Z`,
        remote: n % 2 === 0,
        company: { name: `Acme ${n}`, site: "https://acme.example.com" },
        salary: { amount: 4000 + n, currency: "EUR" },
        tags: ["node"],
        ...(n === 1 ? { note: "first" } : {}),
      }));
      expect(draftType(items)).toEqual({
        mine: false,
        key: "id",
        titleField: "title",
        fields: {
          id: { type: "text", required: true, mine: false },
          title: { type: "text", required: true, mine: false },
          url: { type: "url", required: true, mine: false },
          posted: { type: "date", required: true, mine: false },
          updated: { type: "datetime", required: true, mine: false },
          remote: { type: "yesno", required: true, mine: false },
          "company.name": { type: "text", required: true, mine: false },
          "company.site": { type: "url", required: true, mine: false },
          "salary.amount": { type: "money", required: true, mine: false, currency: "salary.currency" },
          "salary.currency": { type: "text", required: true, mine: false },
          tags: { type: "list", required: true, mine: false },
          note: { type: "text", required: false, mine: false },
        },
      });
    });

    it("a page's schema.org data and an email's items: the url as key, few repeated values as an enum, mixed values as text", () => {
      const offers = Array.from({ length: 10 }, (_, n) => ({
        url: `https://shop.example.com/p/${n}`,
        name: `Disk ${n}`,
        availability: n % 3 === 0 ? "OutOfStock" : "InStock",
        price: n % 2 ? 100 + n : `${100 + n}`,
        sku: n % 2 ? n : `sku-${n}`,
        description: "A disk.\nFast.",
        from: `shop${n}@example.com`,
      }));
      expect(draftType(offers)).toEqual({
        mine: false,
        key: "url",
        titleField: "name",
        fields: {
          url: { type: "url", required: true, mine: false },
          name: { type: "text", required: true, mine: false },
          availability: { type: "enum", values: ["InStock", "OutOfStock"], required: true, mine: false },
          price: { type: "number", required: true, mine: false },
          sku: { type: "text", required: true, mine: false },
          description: { type: "longtext", required: true, mine: false },
          from: { type: "email", required: true, mine: false },
        },
      });
    });

    // M74-T4b2: its fields are acronyms of the samples' keys (jobTitle is job_title), nested ones too
    it("names its fields by the acronyms of the samples' keys, at every level, money's pair too", () => {
      const items = [1, 2, 3].map((n) => ({
        ID: `j-${n}`,
        jobTitle: `Developer ${n}`,
        "posted-at": `2026-11-0${n}`,
        companyInfo: { legalName: `Acme ${n}` },
        pay: { Amount: 4000 + n, currencyCode: "EUR" },
      }));
      const draft = draftType(items);
      expect(draft).toEqual({
        mine: false,
        key: "id",
        titleField: "job_title",
        fields: {
          id: { type: "text", required: true, mine: false },
          job_title: { type: "text", required: true, mine: false },
          posted_at: { type: "date", required: true, mine: false },
          "company_info.legal_name": { type: "text", required: true, mine: false },
          "pay.amount": { type: "money", required: true, mine: false, currency: "pay.currency_code" },
          "pay.currency_code": { type: "text", required: true, mine: false },
        },
      });
      // Saved as they are, the samples fill nothing (data.save matches keys exactly): each field says which key to map.
      const unmapped = checkEntity(draft!, items[0]);
      expect([unmapped.key, unmapped.rejected]).toEqual([null, true]);
      expect(unmapped.problems).toEqual([
        'id isn\'t given: the item has "ID"; map it to id before the save (data.mapTo)',
        'job_title isn\'t given: the item has "jobTitle"; map it to job_title before the save (data.mapTo)',
        'posted_at isn\'t given: the item has "posted-at"; map it to posted_at before the save (data.mapTo)',
        'company_info.legal_name isn\'t given: the item has "companyInfo"; map it to company_info.legal_name before the save (data.mapTo)',
        'pay.amount isn\'t given: the item has "pay.Amount"; map it to pay.amount before the save (data.mapTo)',
        'pay.currency_code isn\'t given: the item has "pay.currencyCode"; map it to pay.currency_code before the save (data.mapTo)',
      ]);
      // Mapped to its fields, they are taken.
      for (const item of items) {
        const mapped = {
          id: item.ID,
          job_title: item.jobTitle,
          posted_at: item["posted-at"],
          company_info: { legal_name: item.companyInfo.legalName },
          pay: { amount: item.pay.Amount, currency_code: item.pay.currencyCode },
        };
        const checked = checkEntity(draft!, mapped);
        expect([checked.key, checked.rejected, checked.problems]).toEqual([item.ID, false, []]);
      }
    });

    // M75-T5: with the type, where each field is in an item: data.mapTo's fields, which map the samples onto it
    it("says where each field is in an item, by the keys as they came: a mapper of the samples onto the draft", () => {
      const items = [1, 2, 3].map((n) => ({
        ID: `j-${n}`,
        jobTitle: `Developer ${n}`,
        "posted-at": `2026-11-0${n}`,
        companyInfo: { legalName: `Acme ${n}` },
        pay: { Amount: 4000 + n, currencyCode: "EUR" },
        labels: ["node", "remote"],
        office: { address: { cityName: "Sofia" } },
      }));
      const draft = draftMapping(items);
      expect(draft?.type).toEqual(draftType(items));
      expect(draft?.paths).toEqual({
        id: "ID",
        job_title: "jobTitle",
        posted_at: "posted-at",
        "company_info.legal_name": "companyInfo.legalName",
        "pay.amount": "pay.Amount",
        "pay.currency_code": "pay.currencyCode",
        labels: "labels",
        "office.address.city_name": "office.address.cityName",
      });
      const mapped = mapItems(draft!.type, draft!.paths, items);
      expect(mapped.invalid).toEqual([]);
      expect(mapped.items[2]).toEqual({
        id: "j-3",
        job_title: "Developer 3",
        posted_at: "2026-11-03",
        company_info: { legal_name: "Acme 3" },
        pay: { amount: 4003, currency_code: "EUR" },
        labels: ["node", "remote"],
        office: { address: { city_name: "Sofia" } },
      });
      // A key read twice (dueDate, then due_date) keeps the first one's path.
      expect(draftMapping([{ id: "a", dueDate: "2026-12-01" }, { id: "b", due_date: "2026-12-02" }])?.paths).toEqual({ id: "id", due_date: "dueDate" });
      expect(draftMapping([])).toBeNull();
    });

    it("drafts nothing without items or without a field that tells them apart", () => {
      expect(draftType([])).toBeNull();
      expect(draftType([{ kind: "a" }, { kind: "a" }])).toBeNull();
    });
  });

  it("says what changed between two versions", () => {
    const next = AppDefinitionSchema.parse({
      ...jobSearch,
      icon: "star",
      types: {
        job: {
          ...jobSearch.types.job,
          fields: {
            ...Object.fromEntries(Object.entries(jobSearch.types.job.fields).filter(([name]) => name !== "tech")),
            salary: { type: "number" },
            rating: { type: "number", mine: true },
          },
        },
        company: { key: "name", fields: { name: { type: "text", required: true } } },
      },
    });
    expect(diffApps(jobSearch, next)).toEqual([
      "icon: briefcase → star",
      "job.tech removed",
      "job.salary: money → number",
      "job.rating added (number mine)",
      "type company added (1 fields)",
    ]);
    // M50: its slots.
    const withSlot = { ...jobSearch, needs: { github: { kind: "credential" as const } } };
    expect(diffApps(jobSearch, withSlot)).toEqual(["slot github added (credential)"]);
    expect(diffApps(withSlot, { ...withSlot, needs: { github: { kind: "credential" as const, label: "GitHub" } } })).toEqual(["slot github changed"]);
    expect(diffApps(withSlot, jobSearch)).toEqual(["slot github removed"]);
  });
});
