import { collections as collectionResources, type PrismaClient } from "@realentity/storm-db";
import { type StepContext, type StepExecutor } from "../runner/step-executor";
import { collectionToWrite, namedCollection, valueAt } from "./data-steps";

type Item = Record<string, unknown>;

interface HistoryInput {
  items: Item[];
  collection: string;
  key: string;
  value: string;
  keep: number;
}

/**
 * data.history (M13): a number per key over time, kept in `collection` (M74-T6d2: by its acronym, made by its first record). Each item gets `history`: the previous value,
 * the change, min and max so far, whether it is the lowest yet, the usual change and this one against it (M29), the
 * median of the earlier values and this one against it (M71: a bill against the usual amount);
 * an item whose value isn't a number gets null. One value per key per run (the first item with that key); only the
 * last `keep` stay. A dry run records nothing.
 */
export class HistoryStep implements StepExecutor {
  readonly type = "data.history";

  constructor(private readonly prisma: PrismaClient) {}

  async execute(input: Record<string, unknown>, context: StepContext): Promise<unknown> {
    const { items, collection, key, value, keep } = input as unknown as HistoryInput;
    const userId = context.userId;
    const readings = items.map((item) => {
      const k = valueAt(item, key);
      const text = typeof k === "string" ? k.trim() : typeof k === "number" ? String(k) : "";
      return { item, key: text, number: numberIn(valueAt(item, value)) };
    });
    const keys = [...new Set(readings.filter((r) => r.key && r.number !== null).map((r) => r.key))];
    // M74-T6d2: by the id its version holds, else by acronym; none yet has no values, and its first record makes it.
    const named = await namedCollection(this.prisma, context, collection);
    const points = named
      ? await collectionResources.points.list(this.prisma, { userId }, named.collectionId, { where: { key: { in: keys } }, orderBy: { at: "asc" } })
      : [];
    const series = new Map<string, number[]>();
    for (const p of points) series.set(p.key, [...(series.get(p.key) ?? []), p.value]);

    const now = new Map<string, number>();
    const out = readings.map(({ item, key: k, number }) => {
      if (!k || number === null) return { ...item, history: null };
      const before = series.get(k) ?? [];
      if (!now.has(k)) now.set(k, number);
      return { ...item, history: historyOf(before, now.get(k)!) };
    });

    if (!context.dryRun && now.size > 0) {
      const at = new Date();
      const { collectionId } = await collectionToWrite(this.prisma, context, collection, named);
      await collectionResources.points.add(this.prisma, { userId }, collectionId, [...now].map(([k, v]) => ({ key: k, value: v, at })));
      for (const k of now.keys()) await collectionResources.points.keepLatest(this.prisma, { userId }, collectionId, k, keep);
    }
    return { items: out, recorded: now.size, unreadable: readings.filter((r) => r.number === null).length };
  }
}

function historyOf(before: number[], value: number) {
  const previous = before.at(-1) ?? null;
  const all = [...before, value];
  const change = previous === null ? null : round(value - previous);
  const usualChange = usualChangeOf(before);
  const median = before.length < 2 ? null : medianOf(before);
  return {
    value,
    previous,
    change,
    changePct: previous === null || previous === 0 ? null : round(((value - previous) / Math.abs(previous)) * 100),
    min: Math.min(...all),
    max: Math.max(...all),
    count: all.length,
    direction: previous === null ? "new" : value > previous ? "up" : value < previous ? "down" : "same",
    lowest: before.length > 0 && value < Math.min(...before),
    usualChange,
    vsUsual: change === null || !usualChange ? null : round(change / Math.abs(usualChange)),
    median,
    vsMedian: !median ? null : round(value / median),
  };
}

/** M29: the median change between consecutive earlier values, once there are 3 changes; null before. */
function usualChangeOf(before: number[]): number | null {
  const changes = before
    .slice(1)
    .map((v, i) => v - before[i])
    .sort((a, b) => a - b);
  if (changes.length < 3) return null;
  return medianOf(changes);
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

const round = (n: number): number => Math.round(n * 100) / 100;

/**
 * A number as shops write it: 1299, "1 299,00 лв.", "€1,299.99", "1.299,99", "12.50", "1.299". With both "." and ","
 * the last one is the decimal mark; a single mark followed by exactly three digits (after a non-zero) groups
 * thousands.
 */
export function numberIn(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const match = /-?\d[\d\s.,'\u00a0\u202f]*/.exec(value);
  if (!match) return null;
  let text = match[0].replace(/[\s'\u00a0\u202f]/g, "").replace(/[.,]+$/, "");
  const lastDot = text.lastIndexOf(".");
  const lastComma = text.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    const decimal = lastDot > lastComma ? "." : ",";
    text = text.split(decimal === "." ? "," : ".").join("").replace(decimal, ".");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const parts = text.split(lastDot >= 0 ? "." : ",");
    const thousands = parts.length > 2 || (parts[1]?.length === 3 && !/^-?0$/.test(parts[0] ?? ""));
    text = thousands ? parts.join("") : parts.join(".");
  }
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}
