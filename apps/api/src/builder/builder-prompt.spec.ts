import { emptyUsage, type ChatRequest, type ChatResponse, type LlmChat } from "@realentity/storm-llm";
import { AppDefinitionSchema, AppPageSchema, FIELD_KINDS, NeedsSchema, PipelineDefinitionSchema, TRIGGER_EVENTS } from "@realentity/storm-shared";
import { defaultCatalog, describeCatalog, describeFormat, PipelineCompiler } from "@realentity/storm-steps";
import { Builder } from "./builder";

const catalog = defaultCatalog();
const types = new Set(catalog.list().map((s) => s.type));
const namespaces = new Set([...types].map((t) => t.split(".")[0]));

/** A model that answers from a script and keeps what it was sent. */
class Script implements LlmChat {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly replies: ChatResponse[]) {}
  send(request: ChatRequest): Promise<ChatResponse> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const next = this.replies.shift();
    return next ? Promise.resolve(next) : Promise.reject(new Error("The script has no more answers"));
  }
}

const builder = (llm: LlmChat = new Script([])) => new Builder(llm, new PipelineCompiler(catalog), catalog);

/** The words in a text that read as a step type (data.save, browser.mapForm), references ({{save.added}}) left out. */
function stepNames(text: string): string[] {
  const words = text.replace(/\{\{[^}]*\}\}/g, "").matchAll(/\b([a-z]+)\.([a-z][a-zA-Z]*)\b/g);
  return [...words].map((m) => m[0]).filter((word) => namespaces.has(word.split(".")[0]));
}

// M72-T1, M72-U1: the prompt from the code, naming only what exists
describe("the builder's system prompt (M72-U1)", () => {
  const { system, tools } = builder();

  it("names only steps that exist, and triggers' events", () => {
    const named = stepNames(system);
    expect(named.length).toBeGreaterThan(types.size);
    expect(named.filter((name) => !types.has(name) && !(TRIGGER_EVENTS as readonly string[]).includes(name))).toEqual([]);
  });

  it("names only tools it has", () => {
    const tools_ = new Set(tools.map((t) => t.name));
    const named = [...system.matchAll(/\b(?:propose|read|list|state|draft)_[a-z]+\b/g)].map((m) => m[0]);
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((name) => !tools_.has(name))).toEqual([]);
  });

  it("has no milestone ids or design-doc sections, nor do the steps read_step gives", () => {
    const ids = /\bM\d{1,3}(-[A-Z]\d+)?\b|docs\/|§/;
    expect(system).not.toMatch(ids);
    expect(describeCatalog(catalog).split("\n").filter((line) => ids.test(line))).toEqual([]);
  });

  it("lists every step in one line, not whole: a fraction of the catalog", () => {
    const index = system.slice(system.indexOf("\nSteps ("));
    expect(index.match(/^- [a-z]+\.[a-zA-Z]+( \[side effect\])?: /gm)).toHaveLength(types.size);
    expect(index).toContain("- email.send [side effect]: Sends an email");
    // The whole catalog alone was 54,000 characters, the prompt with it 67,000.
    expect(system.length).toBeLessThan(42_000);
  });

  it("has the formats generated from their schemas, so a change of a schema reaches it", () => {
    expect(system).toContain(describeFormat(PipelineDefinitionSchema));
    expect(system).toContain(describeFormat(AppDefinitionSchema, { Needs: NeedsSchema, Page: AppPageSchema }));
    for (const kind of FIELD_KINDS) expect(system).toContain(`"${kind}"`);
    for (const event of TRIGGER_EVENTS) expect(system).toContain(`on: "${event}"`);
  });

  // M74-T7d: the object model of docs/glossary.md, in the prompt's own words
  it("says what Storm is made of: data items, never entities; ids it never sees; everything named by acronym", () => {
    expect(system).toContain("\nWhat Storm is made of:\n");
    expect(system).toMatch(/An id, Storm's own, which you never see or write/);
    expect(system).toMatch(/An acronym, which names it everywhere/);
    expect(system).toMatch(/a rename is a new title on the same\s+acronym/);
    // The written parts and the formats (from the schemas) say data item; the trigger events keep their names.
    const beforeSteps = system.slice(0, system.indexOf("\nSteps ("));
    expect(beforeSteps.replace(/entity\.(changed|action)/g, "")).not.toMatch(/entit(y|ies)/i);
  });

  it("changes what an App and its pipelines both depend on in three steps, each holding on its own", () => {
    expect(system).toMatch(/1\. add the new one to\s+the App, keeping the old; 2\. move the pipelines to the new one; 3\. remove the old one\./);
  });

  // M76-T6: a field's control is set on the field, never on a page
  it("says how a field is shown, entered and filtered is its control, set on the field; a page never says how", () => {
    expect(system).toMatch(/How a field is shown, entered and\s+filtered is set on the field, everywhere at once: its "control"/);
    expect(system).toMatch(/a page names its fields, never how they look/);
    // The format (from the schema) gives the controls by kind, a select's source with what it holds.
    expect(system).toContain("ref or text { select: { from, where, sort, display, value } }");
  });

  it("says where a side effect's target may come from once, whole, in the pipeline's rules", () => {
    for (const said of [/Targets of side-effect steps/g, /approves it once in Storm/g, /webhook's body/g]) expect(system.match(said)).toHaveLength(1);
    const rule = system.slice(system.indexOf("- Targets of side-effect steps"), system.indexOf("\n\n", system.indexOf("- Targets of side-effect steps")));
    expect(rule).toMatch(/come from data, never from what an LLM step wrote or an email's\s+text says/);
    expect(rule).toContain('only\n  an email\'s (email.classified\'s "{{trigger.message.*}}") may be a target, never a webhook\'s body');
    expect(rule).toMatch(/a field\s+of a data item of a "mine" type may be a target/);
    expect(rule).toMatch(/is new at the gate until the user approves it once in Storm, then known to the App;\s+never one of another App's data\./);
    // The rules the user may ask around point at it.
    expect(system).toMatch(/its recipient or URL\s+comes only from data \(below\)/);
  });

  it("puts when to make an App under its heading, with how an App and its pipelines work together", () => {
    expect(system).toContain("\nHow an App and its pipelines work together:\n- When what the user describes is about keeping and acting on things");
    expect(system).not.toContain("\nApps: ");
  });

  it("is the same for every builder: nothing in it changes during a chat", () => {
    expect(builder().system).toBe(system);
  });
});

describe("read_step (M72-T1)", () => {
  const reply = (content: ChatResponse["content"], stopReason: string): ChatResponse => ({ content, stopReason, usage: emptyUsage() });

  async function readStep(input: unknown) {
    const llm = new Script([
      reply([{ type: "tool_use", id: "t1", name: "read_step", input }], "tool_use"),
      reply([{ type: "text", text: "Done." }], "end_turn"),
    ]);
    const result = await builder(llm).turn({
      choice: { model: "claude-opus-5-5", effort: "high" },
      history: [],
      user: { role: "user", content: [{ type: "text", text: "Tell me about these steps" }] },
      current: { title: "Mail", trigger: "manual", steps: [], limits: {}, policy: { allowedDomains: [], allowedRecipients: [] } },
      runs: null,
      budget: { tokensLeft: 1_000_000 },
      apps: [],
    });
    expect(result.error).toBeNull();
    const sent = llm.requests[1].messages.at(-1)!.content[0];
    return { content: String(sent.content), isError: sent.is_error === true };
  }

  it("gives each step named whole, with the shared types they use", async () => {
    const { content, isError } = await readStep({ types: ["email.fetch", "email.send"] });
    expect(isError).toBe(false);
    expect(content).toMatch(/^## email\.fetch\n/);
    expect(content).toContain("\n## email.send\n");
    expect(content).toMatch(/Flags: SIDE EFFECT .*; targets: to \(recipient\)/);
    expect(content).toMatch(/\nShared types:\nEmailMessage:\n {2}uid: integer/);
  });

  it("says which ones don't exist, and is an error when none does", async () => {
    const some = await readStep({ types: ["data.save", "data.teleport"] });
    expect(some.isError).toBe(false);
    expect(some.content).toContain("## data.save");
    expect(some.content).not.toContain("Shared types");
    expect(some.content).toContain("No such step: data.teleport.");
    const none = await readStep({ types: ["mail.send"] });
    expect(none).toEqual({ content: "No such step: mail.send. The index in your instructions lists every step there is.", isError: true });
    expect((await readStep({ types: [] })).isError).toBe(true);
  });
});

// The App format's pages, read when a chat writes pages: the prompt names them only
describe("read_pages", () => {
  it("is not in the prompt: there an App's pages are a list of Page", () => {
    const { system } = builder();
    expect(system).toMatch(/\n {2}pages\?: list of Page = \[\] {2}# /);
    expect(system).toContain("a Page is a type's list, view, form or report, whole from read_pages");
    for (const key of ["columns?:", "related?:", "tiles:", "trends?:"]) expect(system).not.toContain(key);
  });

  it("gives every kind of page whole, from the schema", async () => {
    const llm = new Script([
      { content: [{ type: "tool_use", id: "t1", name: "read_pages", input: {} }], stopReason: "tool_use", usage: emptyUsage() },
      { content: [{ type: "text", text: "Done." }], stopReason: "end_turn", usage: emptyUsage() },
    ]);
    const result = await builder(llm).turn({
      choice: { model: "claude-opus-5-5", effort: "high" },
      history: [],
      user: { role: "user", content: [{ type: "text", text: "What can a list page show?" }] },
      current: { title: "Mail", trigger: "manual", steps: [], limits: {}, policy: { allowedDomains: [], allowedRecipients: [] } },
      runs: null,
      budget: { tokensLeft: 1_000_000 },
      apps: [],
    });
    expect(result.error).toBeNull();
    const sent = llm.requests[1].messages.at(-1)!.content[0];
    expect(sent.is_error).not.toBe(true);
    const format = describeFormat(AppPageSchema);
    expect(String(sent.content)).toBe(`Page, one of:${format.slice(format.indexOf("\n"))}`);
    for (const key of ["list: string", "view: string", "form: string", "report: string", "columns?:", "related?:", "tiles:"]) {
      expect(String(sent.content)).toContain(key);
    }
  });
});
