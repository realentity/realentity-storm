import { SYSTEM_APP_KEYS, SYSTEM_APPS } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { defaultCatalog } from "@realentity/storm-steps";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

interface Case {
  name: string;
  file: string;
  description: string;
  notes?: string;
}

const cases = JSON.parse(readFileSync(resolve(__dirname, "../../evals/builder-cases.json"), "utf8")) as Case[];

// M67-T1: the builder's eval has a case per example App and pipeline, each a description as a person would say it
describe("the builder's eval cases (M67)", () => {
  it("has one case per example App and per standalone pipeline, each named once", () => {
    const apps = Object.keys(exampleFiles()).map((id) => `apps/${id}.yaml`);
    const yamls = (folder: string) =>
      readdirSync(resolve(__dirname, "../../../../examples", folder))
        .filter((f) => f.endsWith(".yaml"))
        .map((f) => `${folder}/${f}`);
    // M77-T2: and the pipelines Storm's own Apps set up (examples/system/<folder>).
    const system = SYSTEM_APP_KEYS.flatMap((key) => (SYSTEM_APPS[key].folder ? yamls(`system/${SYSTEM_APPS[key].folder}`) : []));
    expect(cases.map((c) => c.file).sort()).toEqual([...apps, ...yamls("pipelines"), ...system].sort());
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  it("says it in plain words: no step types, no references, no YAML options, no real-looking addresses", () => {
    const types = defaultCatalog()
      .list()
      .map((s) => s.type);
    for (const c of cases) {
      expect([c.name, c.description.trim().length > 40]).toEqual([c.name, true]);
      expect([c.name, types.filter((t) => c.description.includes(t))]).toEqual([c.name, []]);
      expect([c.name, /\{\{|\bforEach\b|\b(mine|required|add): (true|false)\b/.test(c.description)]).toEqual([c.name, false]);
      const emails = c.description.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [];
      expect([c.name, emails.filter((e) => !/@([\w-]+\.)*(example\.(com|org|net)|[\w-]+\.example|[\w-]+\.test)$/.test(e))]).toEqual([c.name, []]);
    }
  });
});
