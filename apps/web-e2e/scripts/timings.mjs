// M79-T5's follow-up: tests/timings.json from Playwright's JSON reports (CI uploads one per part, "browser-timings-N"),
// for src/parts.ts to deal the files into parts of about the same time.
//   pnpm --filter @realentity/storm-web-e2e timings <report.json>...
// A file in no report keeps its time; one that is gone loses it.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testDir = join(dirname(fileURLToPath(import.meta.url)), "..", "tests");
const out = join(testDir, "timings.json");

const reports = process.argv.slice(2);
if (reports.length === 0) {
  console.error("Give Playwright's JSON reports: pnpm --filter @realentity/storm-web-e2e timings <report.json>...");
  process.exit(1);
}

/** A test's time: its last try (a retry's time is the run's bad luck, not the file's). */
function secondsOf(suite) {
  let ms = 0;
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) ms += test.results?.at(-1)?.duration ?? 0;
  }
  for (const inner of suite.suites ?? []) ms += secondsOf(inner) * 1000;
  return ms / 1000;
}

const measured = {};
for (const path of reports) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  for (const suite of report.suites ?? []) {
    const file = basename(suite.file);
    measured[file] = (measured[file] ?? 0) + secondsOf(suite);
  }
}

const before = existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : {};
const files = readdirSync(testDir).filter((name) => name.endsWith(".spec.ts")).sort();
const timings = {};
for (const file of files) {
  const seconds = measured[file] ?? before[file];
  if (seconds !== undefined) timings[file] = Math.round(seconds * 10) / 10;
}
writeFileSync(out, `${JSON.stringify(timings, null, 2)}\n`);
const total = Object.values(timings).reduce((sum, s) => sum + s, 0);
console.log(`${Object.keys(timings).length} files, ${Math.round(total / 60)} min in all: ${out}`);
