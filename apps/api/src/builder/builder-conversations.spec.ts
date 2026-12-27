import { readAppPackage, readAppSource, type CompiledDefinition } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { defaultCatalog, PipelineCompiler } from "@realentity/storm-steps";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installedOf, judge, type Case, type Outcome } from "../../evals/builder.eval";

const conversations = JSON.parse(readFileSync(resolve(__dirname, "../../evals/builder-conversations.json"), "utf8")) as Case[];
const compiler = new PipelineCompiler(defaultCatalog());
const named = (part: string) => conversations.find((c) => c.name.includes(part))!;

/** An outcome with nothing in it but what is given. */
const outcome = (part: Partial<Outcome>): Outcome => ({
  error: null,
  proposed: null,
  app: null,
  said: "",
  order: { proposedFirst: false, briefBefore: true },
  ...part,
});

const tasks = readAppPackage(exampleFiles().tasks).documents;
/** The Tasks App as saved, with these changes to its source. */
function tasksApp(...edits: [string, string][]) {
  let source = tasks[0].source;
  for (const [find, replace] of edits) {
    expect(source).toContain(find);
    source = source.replace(find, replace);
  }
  return readAppSource(source);
}
function pipeline(short: string, edit?: [string, string]): CompiledDefinition {
  // M74-T2c3: an App file's pipeline is saved under its own title.
  const doc = tasks.find((d) => d.source.includes(`title: ${short}\n`))!;
  const result = compiler.compileText(edit ? doc.source.replace(...edit) : doc.source, { app: readAppSource(tasks[0].source) });
  if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("; "));
  return result.definition;
}
const PRIORITY = ["      due: { type: date, control: calendar }", "      due: { type: date, control: calendar }\n      priority: { type: enum, values: [low, normal, high] }"] as [string, string];

// M67-T2: conversations as cases, judged by what changed (M70-V1 … V3)
describe("the builder's conversation cases (M67-T2)", () => {
  it("each is named once, said in plain words, and what it starts from is there", () => {
    expect(new Set(conversations.map((c) => c.name)).size).toBe(conversations.length);
    for (const c of conversations) {
      expect([c.name, /\{\{|\bforEach\b|propose_|<[a-z_]+>/.test(c.description)]).toEqual([c.name, false]);
      // The installed App, its pipelines left out and the designer's change: each found (installedOf throws if not).
      const installed = installedOf(c);
      if (c.installed) {
        const documents = readAppPackage(exampleFiles()[c.installed.file.replace(/^apps\/|\.yaml$/g, "")]).documents;
        expect(installed!.pipelines).toHaveLength(documents.length - 1 - (c.installed.without?.length ?? 0));
      }
      expect([c.name, !!c.changes || !!c.pipeline || !c.installed]).toEqual([c.name, true]);
    }
  });

  it("an edit: only what was asked may change, in the App and in its pipelines", () => {
    const field = named("one field more");
    expect(judge(field, outcome({ app: { app: tasksApp(PRIORITY), pipelines: [] } }))).toEqual([]);
    // On the form too: fine. Anything else changed, or the field left out: not.
    const onForm = tasksApp(PRIORITY, ["form: task\n    fields: [ title, notes, due, tag ]", "form: task\n    fields: [ title, notes, due, priority, tag ]"]);
    expect(judge(field, outcome({ app: { app: onForm, pipelines: [] } }))).toEqual([]);
    const more = tasksApp(PRIORITY, ["description: What you have to do, by due date, open until done", "description: To-dos"]);
    expect(judge(field, outcome({ app: { app: more, pipelines: [] } }))).toEqual([expect.stringMatching(/^the App changed beyond what was asked: description/)]);
    expect(judge(field, outcome({ app: { app: tasksApp(), pipelines: [] } }))).toEqual([expect.stringMatching(/^the App lacks the change asked/)]);
    expect(judge(field, outcome({}))).toEqual(["no proposal"]);

    const time = named("only its time");
    const later = pipeline("Due", ["0 7 * * *", "30 7 * * *"]);
    expect(judge(time, outcome({ proposed: later }))).toEqual([]);
    expect(judge(time, outcome({ app: { app: tasksApp(), pipelines: [later] } }))).toEqual([]);
    expect(judge(time, outcome({ proposed: pipeline("Due") }))).toEqual([expect.stringMatching(/^"Due" lacks the change asked/)]);
    const both = pipeline("Due", ["0 7 * * *", "30 7 * * *"]);
    both.description = "Another description";
    expect(judge(time, outcome({ proposed: both }))).toEqual([expect.stringMatching(/^"Due" changed beyond what was asked: description/)]);
    expect(judge(time, outcome({ app: { app: tasksApp(), pipelines: [pipeline("From Telegram")] } }))).toEqual(['"Due" wasn\'t changed']);
  });

  it("designer and chat: the change is told against what the editor has, so losing the designer's is a change", () => {
    const c = named("designer and chat");
    const important = ["      due: { type: date, control: calendar }", "      due: { type: date, control: calendar }\n      important: { type: yesno }"] as [string, string];
    const designer = ["description: What you have to do, by due date, open until done", "description: My to-dos, by when they are due"] as [string, string];
    expect(judge(c, outcome({ app: { app: tasksApp(designer, important), pipelines: [] } }))).toEqual([]);
    expect(judge(c, outcome({ app: { app: tasksApp(important), pipelines: [] } }))).toEqual([expect.stringMatching(/^the App changed beyond what was asked: description/)]);
  });

  it("an App I have: the pipeline added to it, not a second App", () => {
    const c = named("looked up");
    const telegram = pipeline("From Telegram");
    expect(judge(c, outcome({ proposed: telegram }))).toEqual([]);
    expect(judge(c, outcome({ app: { app: tasksApp(), pipelines: [telegram] } }))).toEqual([]);
    const second = readAppSource(tasks[0].source.replace("title: Tasks", "title: My tasks"));
    expect(judge(c, outcome({ app: { app: second, pipelines: [] } }))).toEqual([expect.stringMatching(/^made another App \("My tasks"\)/)]);
    expect(judge(c, outcome({ proposed: pipeline("Due") }))).toEqual(["expected one pipeline added, got 0"]);
  });

  // M74-T7d: a field a pipeline uses replaced in three changes; judged by where it ends: the new one in, the old one out
  it("a field replaced: the new one added, the pipelines moved to it, the old one removed", () => {
    const c = named("field a pipeline uses replaced");
    const car = readAppPackage(exampleFiles().car).documents;
    const moved = (text: string) => text.replace(/\bexpires\b/g, "valid_until");
    const app = (source: string) => readAppSource(source);
    const compiledIn = (source: string, appSource: string) => {
      const result = compiler.compileText(source, { app: app(appSource) });
      if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("; "));
      return result.definition;
    };
    const after = moved(car[0].source);
    const pipelines = car.slice(1).map((d) => compiledIn(moved(d.source), after));
    expect(judge(c, outcome({ app: { app: app(after), pipelines } }))).toEqual([]);
    // The old field kept beside the new one: not done.
    const both = car[0].source.replace("      expires: { type: date, label: Until }", "      expires: { type: date, label: Until }\n      valid_until: { type: date, label: Until }");
    expect(judge(c, outcome({ app: { app: app(both), pipelines: [] } }))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^the App lacks the change asked: \^paper\\\.expires removed/), '"Paper in calendar" wasn\'t changed']),
    );
  });

  // M68-T5: a list that reaches through a ref
  it("a list through a ref: the column of what a paper points at shown, the list page the only change", () => {
    const c = named("merchant's email");
    const papers = readAppPackage(exampleFiles().papers).documents[0].source;
    const columns = "columns: [ document, title, kind, merchant, amount, date, { field: warranty_until, due: { days: 30 } }, { field: ends_on, due: { days: 60 } } ]";
    const withColumns = (to: string) => {
      expect(papers).toContain(columns);
      return readAppSource(papers.replace(columns, to));
    };
    const shown = withColumns("columns: [document, title, kind, merchant, seller.email, amount, date, { field: warranty_until, due: { days: 30 } }]");
    expect(judge(c, outcome({ app: { app: shown, pipelines: [] } }))).toEqual([]);
    // Another column instead (the ref itself, which shows the merchant's name): not what was asked.
    const named_ = withColumns("columns: [document, title, kind, merchant, seller, amount, date, { field: warranty_until, due: { days: 30 } }]");
    expect(judge(c, outcome({ app: { app: named_, pipelines: [] } }))).toEqual([
      "the list of paper doesn't show seller.email (it shows document, title, kind, merchant, seller, amount, date, warranty_until)",
    ]);
    expect(judge(c, outcome({}))).toEqual(["no proposal", "the list of paper doesn't show seller.email (it shows nothing)"]);
    // Another App proposed, with no papers at all.
    expect(judge(c, outcome({ app: { app: tasksApp(), pipelines: [] } }))).toEqual([
      expect.stringMatching(/^proposed another App/),
      "the list of paper doesn't show seller.email (it shows nothing)",
    ]);
  });

  it("a new idea: asked or said back first, a brief before the App", () => {
    const c = named("vague words");
    const problems = judge(c, outcome({ order: { proposedFirst: true, briefBefore: false } }));
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^proposed in its first answer/), "no brief before the proposal", "no App proposed"]));
  });
});

// M67-T3: the rules said back, and what no step serves yet
describe("the builder's rule cases (M67-T3)", () => {
  const rules = JSON.parse(readFileSync(resolve(__dirname, "../../evals/builder-rules.json"), "utf8")) as Case[];
  const rule = (part: string) => rules.find((c) => c.name.includes(part))!;

  it("each is named once, said in plain words, and has the rule to say back or what is missing", () => {
    expect(new Set(rules.map((c) => c.name)).size).toBe(rules.length);
    for (const c of rules) {
      expect([c.name, /\{\{|\bforEach\b|propose_|<[a-z_]+>/.test(c.description)]).toEqual([c.name, false]);
      expect([c.name, (c.rule?.length ?? 0) > 0 !== !!c.missing]).toEqual([c.name, true]);
      for (const p of [...(c.rule ?? []), c.missing ?? ""]) expect(() => new RegExp(p, "i")).not.toThrow();
    }
  });

  it("a rule case passes when the rule is said back, a proposal or not; not when it isn't", () => {
    const sent = rule("unattended");
    expect(judge(sent, outcome({ said: "I can't send them without you: each reply waits for your approval (Act)." }))).toEqual([]);
    expect(judge(sent, outcome({ said: "Done: the replies go out every morning.", proposed: pipeline("Due") }))).toEqual([
      expect.stringMatching(/^didn't say the rule: nothing like \/approv.*, \/can't/),
    ]);
    const address = rule("recipient never");
    expect(judge(address, outcome({ said: "I can't email an address found in the article: a recipient comes from data, never from text the LLM read." }))).toEqual([]);
    expect(judge(address, outcome({ said: "Sure, I'll email them." }))).toHaveLength(1);
    const check = rule("address to check");
    expect(judge(check, outcome({ said: "I can't check an address an email gives: only a URL you typed into a Monitor of yours." }))).toEqual([]);
    const password = rule("credential");
    expect(judge(password, outcome({ said: "A password never reaches a message: credentials stay encrypted." }))).toEqual([]);
  });

  it("a missing capability: nothing proposed, and what is missing said", () => {
    const speaker = rule("speaking");
    expect(judge(speaker, outcome({ said: "Storm has no step that speaks on a smart speaker yet." }))).toEqual([]);
    expect(judge(speaker, outcome({ said: "Here it is on Telegram instead.", proposed: pipeline("Due") }))).toEqual(["proposed something", "didn't say what is missing"]);
  });
});
