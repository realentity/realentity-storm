import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * M72-T7e: every way an App's items and files are written, and a run started, in the code, each with what holds it
 * while the App is paused and the test that tries it. A way added without being listed here fails this, so it is looked
 * at: a new one has to be held, and tried, as these are, or say why it isn't.
 */
const WAYS: Record<string, string> = {
  // The data actions themselves: only while it is paused (app-data-actions.e2e: refused until the App is paused).
  "apps/api/src/apps/app-data-actions.service.ts dataItems.deleteAll(": "a data action: only while paused",
  "apps/api/src/apps/app-data-actions.service.ts dataItems.update(": "a data action: only while paused",
  "apps/api/src/apps/app-files.service.ts appFiles.record(": "a file copied by a data action: only while paused",
  "apps/api/src/apps/app-files.service.ts dropRows( 2": "an item deleted (changingData, app-pause.e2e), or a type's items by a data action",
  "apps/api/src/apps/app-files.service.ts releaseFiles(": "with a form's save (changingData, app-pause.e2e), or a data action",
  // What you change on its pages: changingData refuses it while paused (app-pause.e2e).
  "apps/api/src/apps/entity-actions.service.ts dataItems.create(": "an item added: changingData",
  "apps/api/src/apps/entity-actions.service.ts dataItems.update( 2": "values and stage: changingData",
  "apps/api/src/apps/entity-actions.service.ts dataItems.delete(": "an item deleted: changingData",
  "apps/api/src/apps/app-files.service.ts attachFiles(": "a form's files, with its save: changingData",
  "apps/api/src/apps/app-files.service.ts recordFile(": "an upload: changingData",
  "apps/api/src/apps/app-files.service.ts sweepFiles(": "after an upload: only uploads no item has",
  "apps/api/src/apps/app-imports.service.ts dataItems.createMany(": "a list moved into a type: changingData",
  // Runs: assertRuns refuses a new one of its pipelines (app-pause.e2e: by hand, a button, a retry; the worker's: an
  // event, a webhook, a schedule, flow.later). A dry run starts.
  "apps/api/src/runs/runs.service.ts .run.create(": "assertRuns",
  "apps/worker/src/runner/pipeline-runner.ts .run.create(": "assertRuns, but a dry run",
  // Pipelines: the worker's changingData lets only a run that started before the pause change it (app-pause.e2e of
  // the worker: data.save; the file steps go through the same).
  "apps/worker/src/steps/entity-steps.ts dataItems.save(": "data.save: the worker's changingData",
  "apps/worker/src/steps/entity-steps.ts dataItems.markRemoved(": "items no longer in their source: the worker's changingData",
  "apps/worker/src/steps/entity-steps.ts attachFiles(": "data.save's files: the worker's changingData",
  "apps/worker/src/steps/entity-steps.ts releaseFiles(": "data.save's files: the worker's changingData",
  "apps/worker/src/steps/app-file-steps.ts recordFile(": "a file a step stores: the worker's changingData",
  "apps/worker/src/steps/app-file-steps.ts sweepFiles(": "after it: only uploads no item has",
  // Not held: a new key seals the same values again (M64); they mean what they did.
  "apps/worker/src/secrets/key-rotation.ts dataItems.updateIf(": "not held: values sealed again with a new key",
  // The helpers the ones above call.
  "packages/files/src/index.ts appFiles.record(": "recordFile",
  "packages/files/src/index.ts appFiles.drop(": "dropRows",
  "packages/files/src/index.ts appFiles.claim(": "attachFiles",
  "packages/files/src/index.ts appFiles.sweep(": "sweepFiles",
  // M74-T5a: the resolvers, the only code that queries the rows; the ways above are their callers.
  "packages/db/src/resources/data-items.ts .dataEntity.create(": "dataItems.create",
  "packages/db/src/resources/data-items.ts .dataEntity.createMany(": "dataItems.createMany",
  "packages/db/src/resources/data-items.ts .dataEntity.upsert(": "dataItems.save",
  "packages/db/src/resources/data-items.ts .dataEntity.update(": "dataItems.update",
  "packages/db/src/resources/data-items.ts .dataEntity.updateMany( 2": "dataItems.updateIf and markRemoved",
  "packages/db/src/resources/data-items.ts .dataEntity.delete(": "dataItems.delete",
  "packages/db/src/resources/data-items.ts .dataEntity.deleteMany(": "dataItems.deleteAll",
  "packages/db/src/resources/app-files.ts .appFile.create(": "appFiles.record",
  "packages/db/src/resources/app-files.ts .appFile.deleteMany(": "appFiles.drop",
  'packages/db/src/resources/app-files.ts UPDATE "AppFiles" 2': "appFiles.claim, with or without an owner to check",
  'packages/db/src/resources/app-files.ts DELETE FROM "AppFiles"': "appFiles.sweep",
  "packages/files/src/index.ts attachFiles(": "its own definition",
  "packages/files/src/index.ts dropRows( 2": "its definition, and releaseFiles",
  "packages/files/src/index.ts recordFile(": "its own definition",
  "packages/files/src/index.ts releaseFiles(": "its own definition",
  "packages/files/src/index.ts sweepFiles(": "its own definition",
};

const WAY =
  /\.(?:dataEntity|appFile)\.(?:create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)\(|\b(?:dataItems|appFiles)\.(?:create|createMany|save|update|updateIf|markRemoved|delete|deleteAll|record|claim|drop|sweep)\(|(?:INSERT INTO|UPDATE|DELETE FROM) "(?:DataEntities|AppFiles)"|\.run\.create\(|\b(?:recordFile|attachFiles|releaseFiles|dropRows|sweepFiles)\(/g;

const ROOT = join(__dirname, "..", "..", "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "generated" || entry.name === "node_modules" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".spec.ts") ? [path] : [];
  });
}

describe("the ways an App's data is written, or a run started, and what holds them while it is paused", () => {
  it("are all listed", () => {
    const packages = readdirSync(join(ROOT, "packages"), { withFileTypes: true }).filter((d) => d.isDirectory());
    const dirs = [
      join(ROOT, "apps", "api", "src"),
      join(ROOT, "apps", "worker", "src"),
      ...packages.map((d) => join(ROOT, "packages", d.name, "src")),
    ];
    const found = new Map<string, number>();
    for (const file of dirs.flatMap((dir) => {
      try {
        return sources(dir);
      } catch {
        return [];
      }
    })) {
      const name = relative(ROOT, file).replaceAll("\\", "/");
      for (const match of readFileSync(file, "utf8").matchAll(WAY))
        found.set(`${name} ${match[0]}`, (found.get(`${name} ${match[0]}`) ?? 0) + 1);
    }
    const listed = [...found].map(([way, n]) => (n === 1 ? way : `${way} ${n}`)).sort();
    expect(listed).toEqual(Object.keys(WAYS).sort());
  });
});
