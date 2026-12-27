import { type AppDefinition } from "@realentity/storm-shared";

/**
 * M74-T4c: the types, fields and states the App's saved version has. Their acronyms never change: the designer renames
 * them by their titles only. One not in it yet (added since the last save, or the App is new) can still have its acronym
 * edited.
 */
export interface SavedParts {
  types: ReadonlySet<string>;
  /** "type.field". */
  fields: ReadonlySet<string>;
  /** "type:state". */
  states: ReadonlySet<string>;
}

export const NOTHING_SAVED: SavedParts = { types: new Set(), fields: new Set(), states: new Set() };

export function savedParts(definition: Pick<AppDefinition, "types"> | null | undefined): SavedParts {
  if (!definition) return NOTHING_SAVED;
  const types = Object.entries(definition.types);
  return {
    types: new Set(types.map(([type]) => type)),
    fields: new Set(types.flatMap(([type, def]) => Object.keys(def.fields).map((field) => `${type}.${field}`))),
    states: new Set(types.flatMap(([type, def]) => (def.stages?.states ?? []).map((state) => `${type}:${state}`))),
  };
}

/**
 * A title as the designer writes it: none when it is empty or the one made from the acronym anyway (what is shown
 * without one), so the text stays as short as it reads.
 */
export function ownTitle(value: string, made: string): string | undefined {
  const title = value.trim();
  return title && title !== made ? title : undefined;
}
