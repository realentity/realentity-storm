import { AppDefinitionSchema, canonicalJson, readAppPackage, readAppSource, type AppDefinition } from "@realentity/storm-shared";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { diffApps } from "./app-diff";

const EXAMPLES = join(__dirname, "../../../examples/apps");

const TASK = {
  key: "name",
  stages: { field: "status", initial: "new", states: ["new", "doing", "done"], moves: [{ from: "new", to: ["doing"] }, { from: "doing", to: ["done"] }] },
  fields: { name: { type: "text", required: true }, notes: { type: "longtext" }, due: { type: "date" } },
};
const app = (type: object = {}, extra: object = {}) => AppDefinitionSchema.parse({ title: "Tasks", types: { Task: { ...TASK, ...type } }, ...extra });

/** Every place in a value, as a path to it. */
function places(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (!value || typeof value !== "object") return [path];
  const inside = Array.isArray(value) ? value.map((v, i) => places(v, [...path, i])) : Object.entries(value).map(([key, v]) => places(v, [...path, key]));
  return [...(path.length > 0 ? [path] : []), ...inside.flat()];
}

/** The App without what is at that place, as it would be saved; null when that isn't an App, or is the same one. */
function without(value: AppDefinition, path: (string | number)[]): AppDefinition | null {
  const copy = structuredClone(value);
  const parent = path.slice(0, -1).reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], copy);
  const last = path.at(-1)!;
  if (Array.isArray(parent)) parent.splice(last as number, 1);
  else delete (parent as Record<string, unknown>)[last];
  const { success, data } = AppDefinitionSchema.safeParse(copy);
  return success && canonicalJson(data) !== canonicalJson(value) ? data : null;
}

// Save takes no line for no change: a change the comparison doesn't see is one that isn't saved.
describe("what changed between two versions of an App", () => {
  it("a type's stages: their states, first one, moves, field and label", () => {
    const stages = (change: object) => diffApps(app(), app({ stages: { ...TASK.stages, ...change } }));
    expect(stages({ states: ["new", "doing", "done", "dropped"] })).toEqual(["Task stage dropped added"]);
    expect(stages({ states: ["new", "doing"], moves: [{ from: "new", to: ["doing"] }] })).toEqual(["Task stage done removed", "Task moves between stages changed"]);
    expect(stages({ states: ["doing", "new", "done"] })).toEqual(["Task stages in another order"]);
    expect(stages({ initial: "doing" })).toEqual(["Task first stage: new → doing"]);
    expect(stages({ field: "state" })).toEqual(["Task stage field: status → state"]);
    expect(stages({ label: "Where it is" })).toEqual(["Task stage label: none → Where it is"]);
    expect(stages({ moves: [...TASK.stages.moves, { from: "done", to: ["new"] }] })).toEqual(["Task moves between stages changed"]);
    const { stages: _, ...plain } = TASK;
    const unstaged = AppDefinitionSchema.parse({ title: "Tasks", types: { Task: plain } });
    expect(diffApps(app(), unstaged)).toEqual(["Task stages removed (new, doing, done)"]);
    expect(diffApps(unstaged, app())).toEqual(["Task stages added (new, doing, done)"]);
  });

  it("a type that becomes mine, or whose description changes", () => {
    expect(diffApps(app(), app({ mine: true }))).toEqual(["Task mine: false → true"]);
    expect(diffApps(app(), app({ description: "Something to do" }))).toEqual(["Task description: none → Something to do"]);
  });

  it("a field's setting that its kind doesn't say: named", () => {
    const labelled = app({ fields: { ...TASK.fields, notes: { type: "longtext", label: "Notes" } } });
    expect(diffApps(app(), labelled)).toEqual(["Task.notes: label changed"]);
  });

  it("the order of types, fields and pages, which is how they are shown", () => {
    const { name, notes, due } = TASK.fields;
    expect(diffApps(app(), app({ fields: { name, due, notes } }))).toEqual(["Task: fields in another order"]);
    // A field added or removed leaves the others in their order.
    expect(diffApps(app(), app({ fields: { name, extra: { type: "text" }, due } }))).toEqual(["Task.notes removed", "Task.extra added (text)"]);
    const other = { key: "name", fields: { name: { type: "text", required: true } } };
    const types = (...of: [string, object][]) => AppDefinitionSchema.parse({ title: "Tasks", types: Object.fromEntries(of) });
    expect(diffApps(types(["Task", TASK], ["Tag", other]), types(["Tag", other], ["Task", TASK]))).toEqual(["types in another order"]);
    const pages = [{ list: "Task", columns: ["name"] }, { view: "Task" }];
    expect(diffApps(app({}, { pages }), app({}, { pages: [...pages].reverse() }))).toEqual(["pages in another order"]);
  });

  // M74-T4b1: a type's title and the field it is named by, each in its own words; a state's title
  it("a type's title, its title field and a state's title", () => {
    expect(diffApps(app(), app({ title: "Things to do" }))).toEqual(["Task title: none → Things to do"]);
    expect(diffApps(app(), app({ titleField: "notes" }))).toEqual(["Task title field: the key → notes"]);
    const { stages } = TASK;
    expect(diffApps(app(), app({ stages: { ...stages, titles: { [stages.states[0]]: "Waiting" } } }))).toEqual([
      `Task stage ${stages.states[0]} title: none → Waiting`,
    ]);
  });

  it("nothing for the same App, whatever the order of a setting's keys", () => {
    expect(diffApps(app(), app())).toEqual([]);
    const { field, initial, states, moves } = TASK.stages;
    expect(diffApps(app(), app({ stages: { moves, states, initial, field } }))).toEqual([]);
  });

  // Whatever the format gets next is seen too: what an example uses, anywhere in it, taken out alone.
  const files = readdirSync(EXAMPLES).filter((file) => file.endsWith(".yaml"));
  it.each(files)("sees anything taken out of %s", (file) => {
    const { source } = readAppPackage(readFileSync(join(EXAMPLES, file), "utf8")).documents.find((d) => d.kind === "app")!;
    const definition = readAppSource(source);
    expect(diffApps(definition, readAppSource(source))).toEqual([]);
    const changed = places(definition).flatMap((path) => {
      const after = without(definition, path);
      return after ? [{ path: path.join("."), lines: diffApps(definition, after) }] : [];
    });
    expect(changed.length).toBeGreaterThan(10);
    expect(changed.filter(({ lines }) => lines.length === 0).map(({ path }) => path)).toEqual([]);
  });
});
