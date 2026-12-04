/** M72-T9: what each of the builder's tools does, in words, for the steps folded under its answer. */
const WORDS: Record<string, string> = {
  read_part: "Read the part",
  read_step: "Read the steps",
  list_examples: "Listed the examples",
  read_example: "Read the example",
  read_app: "Read the App",
  list_runs: "Listed the runs",
  read_run: "Read the run",
  draft_type: "Drafted a type",
  state_plan: "Stated the plan",
  state_brief: "Stated the plan",
  build: "Built",
  create_part: "Made",
  edit_part: "Changed",
  remove_part: "Removed",
  check: "Checked what changed",
  propose_pipeline: "Proposed a pipeline",
  propose_app: "Proposed an App",
};

/** A tool's step in words; one it doesn't know by its name. */
export function stepWords(tool: string): string {
  return WORDS[tool] ?? tool;
}

/** "3 steps", "4 steps, 1 failed". */
export function stepsSummary(steps: { failed: boolean }[]): string {
  const failed = steps.filter((s) => s.failed).length;
  const count = `${steps.length} ${steps.length === 1 ? "step" : "steps"}`;
  return failed > 0 ? `${count}, ${failed} failed` : count;
}
