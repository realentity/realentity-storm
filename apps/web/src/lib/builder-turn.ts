import { type BuilderTurnView } from "@realentity/storm-shared";
import { formatUsd } from "./format";

/**
 * M72-T9: a turn as it goes, in words: what it is doing, what it has spent of what one message may (tokens, for a
 * model without a price), and the parts built so far.
 */
export function turnLines(turn: BuilderTurnView, messageCapUsd: number | null): { doing: string; spent: string; built: string | null } {
  const calls = `${turn.calls} ${turn.calls === 1 ? "call" : "calls"}`;
  const spent =
    messageCapUsd === null
      ? `${calls}, ${turn.tokens.toLocaleString("en")} tokens`
      : `${calls}, ${formatUsd(turn.costUsd)} of this message's ${formatUsd(messageCapUsd)}`;
  const doing = turn.doing ? `${turn.doing[0].toUpperCase()}${turn.doing.slice(1)}` : turn.calls === 0 ? "Starting" : "Thinking";
  return { doing, spent, built: turn.built.length > 0 ? `Built: ${turn.built.join(", ")}` : null };
}
