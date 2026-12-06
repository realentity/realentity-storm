import { type CompiledDefinition, readAppPackage, readAppSource } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";
import { setupOf } from "./setup";

const compiler = new PipelineCompiler(defaultCatalog());

function compiled(source: Record<string, unknown>): CompiledDefinition {
  const result = compiler.compile(source);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.path}: ${e.message}`).join("; "));
  return result.definition;
}

/** An example App's pipelines, compiled against it, and the setup its file writes. */
function example(id: string): { pipelines: CompiledDefinition[]; written: string[] } {
  const { documents, setup } = readAppPackage(exampleFiles()[id]);
  const app = readAppSource(documents[0].source);
  const pipelines = documents.slice(1).map((d) => {
    const result = compiler.compileText(d.source, { app });
    if (!result.ok) throw new Error(`${id} / ${d.key}: ${result.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);
    return result.definition;
  });
  return { pipelines, written: (setup ?? []).map((n) => (n.kind === "recipe" ? `recipe ${n.name}` : n.kind)) };
}

// M67-T7: an App that doesn't say what to set up (made in the chat or by hand) gets its checklist from its pipelines.
describe("setupOf (M67-T7)", () => {
  it("says what the steps need, once each, with the pipelines that need it", () => {
    const inquiries = compiled({
      title: "Clients · Inquiries",
      trigger: { schedule: "*/15 * * * *", tz: "Europe/Sofia" },
      steps: [
        { id: "fetch", type: "email.fetch", with: { sinceDays: 7 } },
        { id: "score", type: "llm.score", with: { items: "{{fetch.messages}}", against: "paid work" } },
        { id: "tell", type: "notify.telegram", with: { text: "New leads" } },
      ],
    });
    const task = compiled({
      title: "Clients · Task",
      trigger: { on: "telegram.command", command: "task" },
      steps: [{ id: "jobs", type: "browser.extract", with: { recipes: ["jobs.example.com/search", "{{setting.board}}"] } }],
    });
    expect(setupOf([inquiries, task])).toEqual([
      { kind: "email", label: 'An email account, for "Inquiries"' },
      { kind: "llm", label: 'The LLM, for "Inquiries"' },
      { kind: "telegram", label: 'Telegram, for "Inquiries", "Task"' },
      // A recipe a setting names isn't known until it is set: its slot asks for it.
      { kind: "recipe", name: "jobs.example.com/search", label: 'The recipe jobs.example.com/search (Recipes: import or teach), for "Task"' },
    ]);
  });

  it("nothing for a pipeline that needs nothing set up; more than three pipelines are counted", () => {
    const plain = (name: string) => compiled({ title: name, steps: [{ id: "tell", type: "notify.telegram", with: { text: "Hi" } }] });
    expect(setupOf([compiled({ title: "Quiet", steps: [{ id: "map", type: "data.map", with: { from: [], expression: "$" } }] })])).toEqual([]);
    expect(setupOf(["A", "B", "C", "D"].map(plain))).toEqual([{ kind: "telegram", label: "Telegram, for 4 of its pipelines" }]);
  });

  // The examples define what Storm can do: each one's written setup covers what its pipelines need.
  it.each(Object.keys(exampleFiles()))("%s: its written setup has everything its pipelines need", (id) => {
    const { pipelines, written } = example(id);
    const needed = setupOf(pipelines).map((n) => (n.kind === "recipe" ? `recipe ${n.name}` : n.kind));
    expect(needed.filter((n) => !written.includes(n))).toEqual([]);
  });
});
