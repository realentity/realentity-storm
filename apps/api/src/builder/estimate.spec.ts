import { estimateOf, estimateText } from "./estimate";

describe("the estimate of a build (M72-T5)", () => {
  it("is the agreed example on Claude Opus 5.5, by the parts and the model's price", () => {
    expect(estimateOf("claude-opus-5-5", 5)).toEqual({ parts: 5, lowUsd: 0.6, highUsd: 1 });
    expect(estimateOf("claude-opus-5-5", 2)).toEqual({ parts: 2, lowUsd: 0.24, highUsd: 0.4 });
    expect(estimateOf("claude-sonnet-5-5", 5)).toEqual({ parts: 5, lowUsd: 0.3, highUsd: 0.5 });
  });

  it("is none with nothing to build, or a model without a price; never $0.00", () => {
    expect(estimateOf("claude-opus-5-5", 0)).toBeNull();
    expect(estimateOf("openai:00000000-0000-4000-8000-00000000e001:qwen3:14b", 3)).toBeNull();
    expect(estimateOf("claude-haiku-5-5", 1)).toEqual({ parts: 1, lowUsd: 0.01, highUsd: 0.01 });
  });

  it("says it is an estimate", () => {
    expect(estimateText({ parts: 2, lowUsd: 0.24, highUsd: 0.4 })).toBe("About $0.24 to $0.40 to build its 2 parts (a rough estimate).");
    expect(estimateText({ parts: 1, lowUsd: 0.01, highUsd: 0.01 })).toBe("About $0.01 to build its part (a rough estimate).");
  });
});
