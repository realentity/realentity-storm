import { type AppDefinition } from "./app";
import { titleFromAcronym } from "./storm-signature";

/** M74-T4a: a part of an App that has an id: its acronym (the text's key, never changed) and its title. */
export interface AppPart {
  acronym: string;
  title: string;
}

/** M74-T4a: a data type of an App, with its fields and its stages' states. */
export interface AppTypePart extends AppPart {
  fields: AppPart[];
  states: AppPart[];
}

/**
 * M74-T4a (everything by id): the types, fields and states an App's definition has, by their acronyms (their keys in
 * its text) and titles: what each save of the App keeps ids for. M74-T4b1: a type's title is its `title`, a field's its
 * `label`, a state's its stage's `titles`; one without, the title made from its acronym.
 */
export function appParts(app: Pick<AppDefinition, "types">): AppTypePart[] {
  return Object.entries(app.types).map(([acronym, type]) => ({
    acronym,
    title: type.title ?? titleFromAcronym(acronym),
    fields: Object.entries(type.fields).map(([field, { label }]) => ({ acronym: field, title: label ?? titleFromAcronym(field) })),
    states: (type.stages?.states ?? []).map((state) => ({ acronym: state, title: type.stages?.titles?.[state] ?? titleFromAcronym(state) })),
  }));
}
