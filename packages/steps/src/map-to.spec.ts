import { AppDefinitionSchema, type AppDefinition, type CompileResult } from "@realentity/storm-shared";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

const compiler = new PipelineCompiler(defaultCatalog());

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

const bills: AppDefinition = AppDefinitionSchema.parse({
  title: "Bills",
  types: {
    bill: {
      key: "bill_key",
      titleField: "issuer",
      stages: { field: "state", states: ["unpaid", "paid"], initial: "unpaid", moves: [{ from: "unpaid", to: ["paid"] }] },
      fields: {
        bill_key: { type: "text", required: true },
        issuer: { type: "text", required: true },
        amount: { type: "money", currency: "currency" },
        currency: { type: "text" },
        due_date: { type: "date" },
        tags: { type: "list", of: "text" },
        scan: { type: "file" },
        note: { type: "text", mine: true },
      },
    },
    payee: { key: "name", mine: true, fields: { name: { type: "text", required: true } } },
  },
  uses: { client: { from: { app: "clients", type: "client" }, fields: ["name"] } },
});

const fetch = { id: "fetch", type: "http.fetch", with: { url: "https://api.example.com/bills", itemsAt: "data" } };
const mapTo = (fields: Record<string, unknown>, type = "bill") => ({ id: "bills", type: "data.mapTo", with: { items: "{{fetch.items}}", type, fields } });
const pipeline = (steps: object[]) => ({ title: "Bills in", app: "bills", policy: { allowedDomains: ["api.example.com"] }, steps });
const compile = (steps: object[]) => compiler.compile(pipeline([fetch, ...steps]), { app: bills });

// M75-T1: a mapper, from the type's side, checked when the pipeline is saved
describe("data.mapTo (M75-T1)", () => {
  const fields = { bill_key: "id", issuer: "issuer.legalName", amount: "total.amount", currency: "total.currency", tags: "labels[].name" };

  it("compiles onto a type of the App, and data.save takes its items", () => {
    ok(compile([mapTo(fields), { id: "save", type: "data.save", with: { type: "bill", items: "{{bills.items}}" } }]));
  });

  it("types its items by the fields it maps: one it doesn't map isn't there", () => {
    const loop = (field: string) => ({
      id: "say",
      type: "notify.telegram",
      forEach: "{{bills.items}}",
      with: { text: `{{item.${field}}}` },
    });
    ok(compile([mapTo(fields), loop("issuer")]));
    const errors = errorsOf(compile([mapTo(fields), loop("due_date")]));
    expect(errors.join("\n")).toMatch(/steps\[2\]\.with\.text: .*due_date/);
  });

  it("refuses a field the type hasn't, one of mine, the stage, a file, and a path that isn't one", () => {
    expect(errorsOf(compile([mapTo({ ...fields, issuer_name: "issuer.name", note: "memo", state: "status", scan: "pdf", due_date: "due..date" })]))).toEqual([
      'steps[1].with.fields.issuer_name: bill has no field "issuer_name" (fields: bill_key, issuer, amount, currency, due_date, tags, scan, note, state)',
      "steps[1].with.fields.note: bill.note is mine: a pipeline can't write it",
      "steps[1].with.fields.state: bill.state is its stage: data.save's stage: moves it",
      "steps[1].with.fields.scan: bill.scan is a file: file.keep keeps one",
      'steps[1].with.fields.due_date: "due..date" isn\'t a path: keys with dots, an element by index (lines[0]) or every one (labels[])',
    ]);
  });

  it("takes every element ([]) only for a list field, and once", () => {
    expect(errorsOf(compile([mapTo({ ...fields, issuer: "issuers[].name", tags: "groups[].labels[].name" })]))).toEqual([
      "steps[1].with.fields.issuer: takes every element (`[]`): only a list field does, and issuer is a text",
      'steps[1].with.fields.tags: "groups[].labels[].name" takes every element (`[]`) once only',
    ]);
  });

  it("maps the key, unless Storm makes it", () => {
    const { bill_key: _key, ...rest } = fields;
    expect(errorsOf(compile([mapTo(rest)]))).toEqual(["steps[1].with.fields.bill_key: the key, bill_key, is mapped: it tells bill's data items apart"]);
  });

  it("writes a path as it is, never through a reference", () => {
    expect(errorsOf(compile([mapTo({ ...fields, issuer: "{{fetch.json.path}}" })]))).toEqual([
      "steps[1].with.fields.issuer: is the path of its value in an item, written as it is, not through a reference",
    ]);
  });

  it("never maps onto a type of mine, nor another App's type", () => {
    expect(errorsOf(compile([mapTo({ name: "name" }, "payee")]))).toEqual(["steps[1].with.type: payee is a type of mine: pipelines read it, only the user writes it"]);
    expect(errorsOf(compile([mapTo({ name: "name" }, "client")]))).toEqual(["steps[1].with.type: client is another App's type (uses:): this App only reads it"]);
    expect(errorsOf(compile([mapTo({ name: "name" }, "invoice")]))).toEqual([expect.stringMatching(/^steps\[1\]\.with\.type: "Bills" has no type "invoice"/)]);
  });

  it("maps one field at least", () => {
    expect(errorsOf(compile([mapTo({})]))).toEqual([
      "steps[1].with.fields: maps one field at least",
      "steps[1].with.fields.bill_key: the key, bill_key, is mapped: it tells bill's data items apart",
    ]);
  });

  it("is outside data: a field of it is never a target", () => {
    const send = {
      id: "send",
      type: "email.send",
      forEach: "{{bills.items}}",
      with: { to: "{{item.issuer}}", subject: "Your bill", body: "Paid" },
    };
    expect(errorsOf(compile([mapTo(fields), send])).join("\n")).toMatch(/can't be a target/);
  });
});
