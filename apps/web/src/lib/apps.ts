import { readAppPackage } from "@realentity/storm-shared";
import { parseDocument } from "yaml";

/**
 * A new App from nothing (M35): one type with one field, to grow in the designer. No description (its box says what
 * goes there), and no comment on the key: renamed in the designer, it would say the old name.
 */
export const EMPTY_APP = `title: My App
icon: list
types:
  item:
    key: name
    fields:
      name: { type: text, required: true }
`;

/**
 * The ready-made Apps in examples/apps, without their pipelines (comments and all), by their title. M74-T2c1: without
 * the acronym the file gives it, so a new App from one gets a free one, made from its title.
 */
export const APP_TEMPLATES: { name: string; description: string; source: string }[] = Object.values(
  import.meta.glob<string>("../../../../examples/apps/*.yaml", { query: "?raw", import: "default", eager: true }),
)
  .map((text) => {
    const document = parseDocument(readAppPackage(text).documents[0].source);
    document.delete("acronym");
    const parsed = document.toJS() as { title?: string; description?: string };
    return { name: parsed.title ?? "App", description: parsed.description ?? "", source: document.toString({ lineWidth: 0 }) };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

/** A step output with a list of objects to draft a type from. */
export function hasItems(output: unknown): boolean {
  if (!output || typeof output !== "object") return false;
  return Object.values(output).some(
    (v) => Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === "object" && !Array.isArray(x)),
  );
}
