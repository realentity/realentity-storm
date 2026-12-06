import { type AppDefinition } from "./app";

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
 * its text) and titles: what each save of the App keeps ids for. A type's title is its key until types have a title of
 * their own (M74-T4b); a field's, its label, else its key; a state's, itself.
 */
export function appParts(app: Pick<AppDefinition, "types">): AppTypePart[] {
  return Object.entries(app.types).map(([acronym, type]) => ({
    acronym,
    title: acronym,
    fields: Object.entries(type.fields).map(([field, { label }]) => ({ acronym: field, title: label ?? field })),
    states: (type.stages?.states ?? []).map((state) => ({ acronym: state, title: state })),
  }));
}
