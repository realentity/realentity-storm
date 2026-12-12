import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readAppPackage } from "./app-package";
import { SYSTEM_APP_KEYS, SYSTEM_APPS } from "./system-apps";

/**
 * The examples in the repository, for tests and evals (Node only, so not part of the package's index): each App's file
 * in examples/apps and (M77) the pipelines Storm's own Apps set up, in examples/system/<folder>. M77-T5: no pipeline
 * stands alone; what tests and evals still need of the ones dropped is in test-fixtures (`testFixture`).
 */

function examplesDir(): string {
  let dir = process.cwd();
  while (!existsSync(join(dir, "examples", "apps"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error("examples/apps not found above the working directory");
    dir = parent;
  }
  return join(dir, "examples");
}

const read = (...path: string[]) => readFileSync(join(examplesDir(), ...path), "utf8").replaceAll("\r\n", "\n");
const yamlFiles = (folder: string) => readdirSync(join(examplesDir(), folder)).filter((f) => f.endsWith(".yaml"));

/** M77: examples/system's folders, one per system App that has examples. */
const systemFolders = () => SYSTEM_APP_KEYS.flatMap((key) => (SYSTEM_APPS[key].folder ? [SYSTEM_APPS[key].folder] : []));

/** M77: the pipelines Storm's own Apps set up, "<file>.yaml" (each says its App: `app: topics`). */
export function systemPipelineFiles(): string[] {
  return systemFolders().flatMap((folder) => yamlFiles(join("system", folder)));
}

/** Each App's file as written, by its id (the file's name). */
export function exampleFiles(): Record<string, string> {
  return Object.fromEntries(yamlFiles("apps").map((f) => [f.replace(/\.yaml$/, ""), read("apps", f)]));
}

/** Each App as Storm keeps it, without its pipelines. */
export function exampleApps(): string[] {
  return Object.values(exampleFiles()).map((text) => readAppPackage(text).documents[0].source);
}

/** Every pipeline: "<its key in its App's file>.yaml", or (M77) a file of examples/system. */
export function examplePipelineFiles(): string[] {
  const inApps = Object.values(exampleFiles()).flatMap((text) => readAppPackage(text).documents.flatMap((d) => (d.key ? [`${d.key}.yaml`] : [])));
  return [...inApps, ...systemPipelineFiles()];
}

/** "apps/bills.yaml": the App as Storm keeps it. "bills.yaml": the pipeline of that key, or of examples/system. */
export function exampleYaml(file: string): string {
  const name = file.replace(/\.yaml$/, "");
  if (name.startsWith("apps/")) return readAppPackage(read(`${name}.yaml`)).documents[0].source;
  const system = systemFolders().find((folder) => existsSync(join(examplesDir(), "system", folder, file)));
  if (system) return read("system", system, file);
  for (const text of Object.values(exampleFiles())) {
    const found = readAppPackage(text).documents.find((d) => d.key === name);
    if (found) return found.source;
  }
  throw new Error(`No example has a pipeline "${name}"`);
}

/** M77-T5: a pipeline only tests and evals use (test-fixtures/<file>), not an example: recruiter-replies.yaml, cold-weather.yaml. */
export function testFixture(file: string): string {
  return readFileSync(join(dirname(examplesDir()), "test-fixtures", file), "utf8").replaceAll("\r\n", "\n");
}
