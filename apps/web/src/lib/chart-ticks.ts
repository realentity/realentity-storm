/** An axis on round numbers: from `low` to `high` (widened to whole steps), its ticks, and the decimals they need. */
export interface Ticks {
  low: number;
  high: number;
  ticks: number[];
  decimals: number;
}

/**
 * M73-T5: an axis's ticks on round numbers (1, 2 or 5 × 10ⁿ apart), three to five of them, covering low to high: a count
 * of at most 2 reads 0, 1, 2, 3 rather than 0.00, 1.10, 2.20. A whole step needs no decimals. With `whole` (the values
 * are whole numbers, as counts are) the step is at least 1: a count of 1 every week reads 0, 1, 2, not 0.95, 1.00, 1.05.
 */
export function niceTicks(low: number, high: number, whole = false): Ticks {
  const span = high > low ? high - low : Math.abs(high) || 1;
  const raw = span / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const nice = [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw)!;
  const step = whole ? Math.max(1, nice) : nice;
  const from = Math.floor(low / step) * step;
  const to = Math.max(Math.ceil(high / step) * step, from + step);
  const decimals = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const count = Math.round((to - from) / step);
  const ticks = Array.from({ length: count + 1 }, (_, i) => Number((from + i * step).toFixed(decimals)));
  return { low: ticks[0], high: ticks.at(-1)!, ticks, decimals };
}

/** A tick's short label: 2, 12.5, 340, 18.2k, 1.4M, with the axis's decimals below ten thousand. */
export function tickLabel(value: number, decimals: number): string {
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (Math.abs(value) >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  return value.toFixed(decimals);
}
