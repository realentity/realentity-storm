import { AppDefinitionSchema, type AppDefinition, type CompileResult } from "@realentity/storm-shared";
import { defaultCatalog } from "./catalog";
import { PipelineCompiler } from "./compiler";

// M73-T4: what the compiler's mutants showed untested (pnpm mutation compiler): each a change no test noticed.

const compiler = new PipelineCompiler(defaultCatalog());

function ok(result: CompileResult): Extract<CompileResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got:\n${result.errors.map((e) => `${e.path}: ${e.message}`).join("\n")}`);
  return result;
}

function errorsOf(result: CompileResult): string[] {
  if (result.ok) throw new Error("expected compile errors");
  return result.errors.map((e) => `${e.path}: ${e.message}`);
}

/** Notes without stages; tasks with stages, moved by a pipeline from new to started, by the user only after it. */
const work: AppDefinition = AppDefinitionSchema.parse({
  title: "Work",
  types: {
    note: { key: "title", fields: { title: { type: "text", required: true } } },
    task: {
      key: "title",
      stages: {
        field: "status",
        initial: "new",
        states: ["new", "started", "done"],
        moves: [
          { from: "new", to: ["started"], by: ["pipeline"] },
          { from: "started", to: ["done"], by: ["me"] },
        ],
      },
      fields: { title: { type: "text", required: true } },
    },
  },
});

const pipeline = (steps: Record<string, unknown>[], app: AppDefinition = work) =>
  compiler.compile({ title: "Work", app: "work", steps }, { app });

describe("the compiler, where its mutants showed a test missing", () => {
  it("an App given whose acronym isn't the one the pipeline names isn't its App", () => {
    const papers = AppDefinitionSchema.parse({ title: "Papers", types: { note: { key: "title", fields: { title: { type: "text" } } } } });
    expect(errorsOf(pipeline([{ id: "read", type: "data.read", with: { type: "note" } }], papers))).toEqual([
      'app: there is no App "work" (by its acronym)',
    ]);
  });

  it("data.read's stageDates only on a type with stages", () => {
    ok(pipeline([{ id: "read", type: "data.read", with: { type: "task", stageDates: true } }]));
    expect(errorsOf(pipeline([{ id: "read", type: "data.read", with: { type: "note", stageDates: true } }]))).toEqual([
      "steps[0].with.stageDates: note has no stages",
    ]);
    ok(pipeline([{ id: "read", type: "data.read", with: { type: "note", stageDates: false } }]));
  });

  it("data.save's stage written in the pipeline is one of its type's states; one from a reference is the runner's to check", () => {
    const save = (type: string, stage: string) => [
      { id: "read", type: "data.read", with: { type: "note" } },
      { id: "pick", type: "data.map", with: { from: "{{read.items}}", expression: "'started'" } },
      { id: "save", type: "data.save", with: { items: "{{read.items}}", type, stage } },
    ];
    ok(pipeline(save("task", "started")));
    expect(errorsOf(pipeline(save("task", "parked")))).toEqual([
      'steps[2].with.stage: "parked" is not a state of task (states: new, started, done)',
    ]);
    expect(errorsOf(pipeline(save("note", "started")))).toEqual(["steps[2].with.stage: note has no stages"]);
    ok(pipeline(save("task", "{{pick.value}}")));
  });

  it("a save of the stage field is allowed when one of the type's moves is a pipeline's, though not all are", () => {
    ok(
      pipeline([
        { id: "read", type: "data.read", with: { type: "task" } },
        { id: "save", type: "data.save", with: { items: "{{read.items}}", type: "task" } },
      ]),
    );
  });

  it("a condition that isn't one is an error, not a crash", () => {
    expect(() => pipeline([{ id: "read", type: "data.read", with: { type: "note", where: [null] } }])).not.toThrow();
    expect(pipeline([{ id: "read", type: "data.read", with: { type: "note", where: [null] } }]).ok).toBe(false);
  });

  it("a reference with an empty part isn't one", () => {
    expect(
      errorsOf(
        pipeline([
          { id: "read", type: "data.read", with: { type: "note" } },
          { id: "tell", type: "notify.telegram", with: { text: "{{read..items}}" } },
        ]),
      ),
    ).toEqual(["steps[1].with.text: {{read..items}} is not a valid reference"]);
  });

  it("a transformed value is text, whatever it was: a count as base64 goes where text goes", () => {
    ok(
      pipeline([
        { id: "read", type: "data.read", with: { type: "note" } },
        { id: "tell", type: "notify.telegram", with: { text: "{{read.count | base64}}" } },
      ]),
    );
  });
});
