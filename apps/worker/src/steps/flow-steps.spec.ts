import { type LaterStarts } from "../runner/later";
import { type StepContext } from "../runner/step-executor";
import { FlowLaterStep } from "./flow-steps";

// M72-T10 (references by id): flow.later starts the pipeline its version holds by id; one it holds none for, none
describe("flow.later", () => {
  const scheduled: Parameters<LaterStarts["schedule"]>[0][] = [];
  const later = {
    schedule: (request: Parameters<LaterStarts["schedule"]>[0]) => {
      scheduled.push(request);
      return Promise.resolve({ scheduledStartId: "s-1", replaced: 0 });
    },
  } as unknown as LaterStarts;
  const step = new FlowLaterStep(later);
  const context = (pipelineIds?: Record<string, string>) => ({ runId: "r-1", userId: "u-1", dryRun: false, ...(pipelineIds ? { pipelineIds } : {}) }) as unknown as StepContext;
  const input = { pipeline: "reminder", after: "1d", data: {} };

  beforeEach(() => scheduled.splice(0));

  it("starts the one it holds, by its id", async () => {
    await step.execute(input, context({ reminder: "p-1" }));
    expect(scheduled).toEqual([expect.objectContaining({ pipeline: "reminder", pipelineId: "p-1" })]);
  });

  it("starts none it holds none for, though a pipeline has that name", async () => {
    await expect(step.execute(input, context({}))).rejects.toThrow('No pipeline is chosen for "reminder": choose it, and save this pipeline again');
    expect(scheduled).toEqual([]);
  });

  // M74-T2c2: no version names a pipeline by name any more: one that holds no ids starts none either.
  it("starts none for a version that holds no ids", async () => {
    await expect(step.execute(input, context())).rejects.toThrow('No pipeline is chosen for "reminder"');
    expect(scheduled).toEqual([]);
  });

  // M73-T5: `after: 0m` is now, never a time that has passed; an `at` can be.
  it("starts it now for after 0m; refuses an at that has passed", async () => {
    const before = Date.now();
    await step.execute({ ...input, after: "0m" }, context({ reminder: "p-1" }));
    expect(scheduled[0].fireAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(scheduled[0].fireAt.getTime()).toBeLessThanOrEqual(Date.now());
    const at = { pipeline: "reminder", at: "2020-01-01T09:00:00Z", timeZone: "UTC", data: {} };
    await expect(step.execute(at, context({ reminder: "p-1" }))).rejects.toThrow("flow.later's time 2020-01-01T09:00:00.000Z has passed");
    expect(scheduled).toHaveLength(1);
  });
});
