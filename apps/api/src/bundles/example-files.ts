import { exampleFiles } from "@realentity/storm-shared/example-files";
import { createHash } from "node:crypto";

/** Row 50: the example Apps Storm comes with (examples/apps), by id: what an App installed from one is compared with. */
export const EXAMPLE_FILES = Symbol("EXAMPLE_FILES");
export type ExampleFiles = () => Record<string, string>;

let shipped: Record<string, string> | null = null;

/** The files of the api's image (or the repository), read once; none in an install without the examples folder. */
export const shippedExamples: ExampleFiles = () => {
  if (!shipped) {
    try {
      shipped = exampleFiles();
    } catch {
      shipped = {};
    }
  }
  return shipped;
};

/** Row 50: an example's file as one value: another one when anything in it changed, comments too. */
export function fingerprintOf(text: string): string {
  return createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
}
