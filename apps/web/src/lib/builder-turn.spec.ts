import { describe, expect, it } from "vitest";
import { turnLines } from "./builder-turn";

const turn = { startedAt: "2026-12-03T09:00:00.000Z", calls: 0, costUsd: 0, tokens: 0, doing: null, built: [] };

describe("a turn as it goes, in words (M72-T9)", () => {
  it("what it is doing: starting, thinking, or the part it builds", () => {
    expect(turnLines(turn, 1).doing).toBe("Starting");
    expect(turnLines({ ...turn, calls: 2 }, 1).doing).toBe("Thinking");
    expect(turnLines({ ...turn, calls: 2, doing: 'building the App "Papers"' }, 1).doing).toBe('Building the App "Papers"');
  });

  it("what it spent of what one message may, or its tokens for a model without a price", () => {
    expect(turnLines({ ...turn, calls: 1, costUsd: 0.25 }, 1).spent).toBe("1 call, $0.2500 of this message's $1.00");
    expect(turnLines({ ...turn, calls: 3, tokens: 12_500 }, null).spent).toBe("3 calls, 12,500 tokens");
  });

  it("the parts built so far; none said while there are none", () => {
    expect(turnLines(turn, 1).built).toBeNull();
    expect(turnLines({ ...turn, built: ["Papers", "Read paper"] }, 1).built).toBe("Built: Papers, Read paper");
  });
});
