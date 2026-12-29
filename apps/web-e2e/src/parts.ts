import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * M79-T5's follow-up: the browser tests in parts of about the same time, not the same count (Playwright's own shard
 * counts tests, and the example Apps' files take many times the others). Each file's seconds are in
 * `tests/timings.json` (`pnpm --filter @realentity/storm-web-e2e timings <report.json>…` writes it from Playwright's
 * JSON reports, which CI uploads); the files are dealt longest first, each to the part with the least time so far. A
 * file not in the timings counts as a typical one (the median). The same files give the same parts in every job.
 */
export function partFiles(testDir: string, current: number, total: number): string[] {
  const files = readdirSync(testDir)
    .filter((name) => name.endsWith(".spec.ts"))
    .sort();
  const timings = readTimings(join(testDir, "timings.json"));
  const known = Object.values(timings).sort((a, b) => a - b);
  const typical = known.length > 0 ? known[Math.floor(known.length / 2)] : 1;
  const weighted = files.map((file) => ({ file, seconds: timings[file] ?? typical }));
  // Longest first; equal ones by name, so the order is the same everywhere.
  weighted.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
  const parts = Array.from({ length: total }, () => ({ seconds: 0, files: [] as string[] }));
  for (const { file, seconds } of weighted) {
    const lightest = parts.reduce((best, part, index) => (part.seconds < parts[best].seconds ? index : best), 0);
    parts[lightest].seconds += seconds;
    parts[lightest].files.push(file);
  }
  return parts[current - 1]?.files.sort() ?? [];
}

function readTimings(path: string): Record<string, number> {
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
}
