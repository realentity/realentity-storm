import { StormNotFoundError } from "./resolver";

/** What `AppPartIds` is made from: an App's types as kept (app-types.ts), each with its fields and states. */
export interface KeptTypeIds {
  id: string;
  acronym: string;
  fields: readonly { id: string; acronym: string }[];
  states: readonly { id: string; acronym: string }[];
}

/**
 * M74-T5b1: the ids of an App's data types, their fields and their states, by their acronyms in its current version
 * (`appTypes.ids`). The App's text names its parts by acronym; whatever reads or writes its data takes their ids here,
 * once, and passes those on: the data resolvers take ids only, so a type is never taken for another App's of the same
 * acronym, nor a field for another type's.
 */
export class AppPartIds {
  private readonly types: ReadonlyMap<string, { id: string; fields: ReadonlyMap<string, string>; states: ReadonlyMap<string, string> }>;

  constructor(
    readonly appId: string,
    types: readonly KeptTypeIds[],
  ) {
    this.types = new Map(
      types.map((t) => [t.acronym, { id: t.id, fields: new Map(t.fields.map((f) => [f.acronym, f.id])), states: new Map(t.states.map((s) => [s.acronym, s.id])) }]),
    );
  }

  /** A type's id; null: the App has no such type. */
  tryType(type: string): string | null {
    return this.types.get(type)?.id ?? null;
  }

  /** A type's id; the App has no such type: StormNotFoundError. */
  type(type: string): string {
    const id = this.tryType(type);
    if (id === null) throw new StormNotFoundError("type");
    return id;
  }

  /** A field's id (and its type's); null: the App's type has no such field. */
  tryField(type: string, field: string): { typeId: string; fieldId: string } | null {
    const kept = this.types.get(type);
    const fieldId = kept?.fields.get(field);
    return kept && fieldId ? { typeId: kept.id, fieldId } : null;
  }

  /** A field's id (and its type's); none: StormNotFoundError. */
  field(type: string, field: string): { typeId: string; fieldId: string } {
    const ids = this.tryField(type, field);
    if (!ids) throw new StormNotFoundError("field");
    return ids;
  }

  /** A state's id; null: the App's type has no such state. */
  tryState(type: string, state: string): string | null {
    return this.types.get(type)?.states.get(state) ?? null;
  }
}
