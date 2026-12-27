import { appAcronym, definitionToSource, type AppDefinition, type CompiledDefinition, type DraftTypeView } from "@realentity/storm-shared";
import { stringify } from "yaml";

/**
 * What a builder chat's user message shows besides the user's words (M34, M38-T5): the user's Apps, the App the chat
 * is about, a draft open in the editor. The service frames each turn with these; the builder's eval (M67-T2) does too.
 */

/** <apps>: each App by its title (M74-T2c1: with the acronym its pipelines name it by), its types with their fields. */
export function appsBlock(apps: AppDefinition[]): string {
  const lines = apps.map((a) => `${a.title} (app: ${appAcronym(a)}): ${Object.entries(a.types).map(([t, d]) => `${t} (${Object.keys(d.fields).join(", ")})`).join("; ")}`);
  return `<apps>\n${lines.join("\n") || "none yet"}\n</apps>`;
}

/** <current_app>: the App this chat is about, whole, with its pipelines (M74-T7b: by its acronym, with its title). */
export function currentAppBlock(about: { name: string; acronym: string; source: string; pipelines: CompiledDefinition[] }): string {
  return `<current_app acronym="${about.acronym}" title="${about.name}">\n${about.source}${about.pipelines.map((p) => `\n<app_pipeline>\n${definitionToSource(p)}</app_pipeline>`).join("")}\n</current_app>`;
}

/** What read_app gives (M70-T3): the App's source, then each of its pipelines as a document of its own. */
export function appLookupText(app: { source: string; pipelines: CompiledDefinition[] }): string {
  return `${app.source}${app.pipelines.map((p) => `\n---\n${definitionToSource(p)}`).join("")}`;
}

/** <editor_draft>: what the user has open in the editor now, not saved yet. */
export function editorDraftBlock(source: string): string {
  // Ending in one newline, however many it had (a loop: a regex for it is slow on many newlines).
  let end = source.length;
  while (end > 0 && source[end - 1] === "\n") end--;
  return `<editor_draft>\n${source.slice(0, end)}\n</editor_draft>`;
}

/**
 * What draft_type gives (M30-T7): the type drafted from a run's step, and (M75-T5) where each field is in an item, as
 * data.mapTo's fields: the type and its mapper together.
 */
export function draftTypeText(draft: Pick<DraftTypeView, "samples" | "source" | "paths">): string {
  const paths = Object.entries(draft.paths ?? {});
  const fields = paths.length > 0 ? `\nWhere each field is in an item (data.mapTo's fields):\n${stringify({ fields: Object.fromEntries(paths) }, { lineWidth: 0 })}` : "";
  return `Drafted from ${draft.samples} item(s):\n${draft.source}${fields}`;
}
