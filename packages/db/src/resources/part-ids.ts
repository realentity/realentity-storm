import { type HeldTypeIds } from "@realentity/storm-shared";
import { StormNotFoundError, StormRemadeError } from "./resolver";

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

  /**
   * `held` (M74-T5c): the ids a pipeline's version was saved with (`DefinitionRefs.types`): a type it holds is taken only
   * while it, and each of its fields and states it holds, is the one it was then (StormRemadeError: one was removed and
   * made again since). A part it holds that is gone is gone, as for any; one added since is taken as it is.
   */
  constructor(
    readonly appId: string,
    types: readonly KeptTypeIds[],
    private readonly held: Readonly<Record<string, HeldTypeIds>> = {},
  ) {
    this.types = new Map(
      types.map((t) => [t.acronym, { id: t.id, fields: new Map(t.fields.map((f) => [f.acronym, f.id])), states: new Map(t.states.map((s) => [s.acronym, s.id])) }]),
    );
  }

  /** A type's id; null: the App has no such type. */
  tryType(type: string): string | null {
    const kept = this.types.get(type);
    if (!kept) return null;
    const held = Object.hasOwn(this.held, type) ? this.held[type] : undefined;
    if (held) {
      const remade = (what: string, ids: Record<string, string>, now: ReadonlyMap<string, string>) => {
        const acronym = Object.keys(ids).find((a) => now.has(a) && now.get(a) !== ids[a]);
        return acronym ? `the ${what} "${acronym}" of ${type}` : null;
      };
      const which =
        held.id !== kept.id ? `the type "${type}"` : (remade("field", held.fields, kept.fields) ?? remade("state", held.states, kept.states));
      if (which) throw new StormRemadeError(which);
    }
    return kept.id;
  }

  /** A type's id; the App has no such type: StormNotFoundError. */
  type(type: string): string {
    const id = this.tryType(type);
    if (id === null) throw new StormNotFoundError("type");
    return id;
  }

  /** A field's id (and its type's); null: the App's type has no such field. */
  tryField(type: string, field: string): { typeId: string; fieldId: string } | null {
    const typeId = this.tryType(type);
    const fieldId = this.types.get(type)?.fields.get(field);
    return typeId !== null && fieldId ? { typeId, fieldId } : null;
  }

  /** A field's id (and its type's); none: StormNotFoundError. */
  field(type: string, field: string): { typeId: string; fieldId: string } {
    const ids = this.tryField(type, field);
    if (!ids) throw new StormNotFoundError("field");
    return ids;
  }

  /** A state's id; null: the App's type has no such state. */
  tryState(type: string, state: string): string | null {
    if (this.tryType(type) === null) return null;
    return this.types.get(type)?.states.get(state) ?? null;
  }
}
