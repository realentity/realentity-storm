import { costUsd, hasCost, type TokenCounts } from "@realentity/storm-llm";
import type { BuilderEstimateView } from "@realentity/storm-shared";

/**
 * M72-T5: what building one part uses, from little to much: what it reads that isn't cached yet, and what it writes
 * (thinking too). Assumed, not measured: M72's agreed example ($0.60 to $1.00 for five parts on Claude Opus 5.5). Its
 * first paid run (M72-V1) measures it.
 */
const PART: { low: TokenCounts; high: TokenCounts } = {
  low: { inputTokens: 0, cacheWriteTokens: 4_000, cacheReadTokens: 0, outputTokens: 5_000 },
  high: { inputTokens: 0, cacheWriteTokens: 8_000, cacheReadTokens: 0, outputTokens: 8_000 },
};

/** A rough estimate of what building this many parts costs; null: nothing to build, or a model without a price. */
export function estimateOf(model: string, parts: number): BuilderEstimateView | null {
  if (parts === 0 || !hasCost(model)) return null;
  const usd = (tokens: TokenCounts) => Math.max(0.01, Math.round(costUsd(model, tokens) * parts * 100) / 100);
  return { parts, lowUsd: usd(PART.low), highUsd: usd(PART.high) };
}

/** "About $0.24 to $0.40 to build its 2 parts (a rough estimate)." */
export function estimateText({ parts, lowUsd, highUsd }: BuilderEstimateView): string {
  const range = lowUsd === highUsd ? `$${lowUsd.toFixed(2)}` : `$${lowUsd.toFixed(2)} to $${highUsd.toFixed(2)}`;
  return `About ${range} to build ${parts === 1 ? "its part" : `its ${parts} parts`} (a rough estimate).`;
}
