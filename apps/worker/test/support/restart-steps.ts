import { PipelineCompiler } from "@realentity/storm-steps";
import { z } from "zod";
import { catalog } from "./test-steps";

/** M73-T4: the test steps and one that drives the headed browser, for the worker the restart tests start and kill. */
export const restartCatalog = catalog.with({
  type: "test.watch",
  description: "drives the headed browser",
  sideEffect: false,
  saasSafe: false,
  headed: true,
  input: z.object({ url: z.string() }),
  output: z.object({ seen: z.boolean() }),
});

export const restartCompiler = new PipelineCompiler(restartCatalog);
