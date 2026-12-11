import { resolveIn, type AppTypePart, type HeldTypeIds, type StormIdentity, type StormLookup, type StormSignature } from "@realentity/storm-shared";
import { apps } from "./apps";
import { AppPartIds } from "./part-ids";
import { orNull, ownerWhere, type Db, type Owner } from "./resolver";

/** M74-T4a: a part of an App as kept: its id, acronym and title. */
export type KeptPart = StormIdentity;

/** M74-T4a: a data type of an App as kept, with its fields and its stages' states. */
export interface KeptType extends KeptPart {
  fields: KeptPart[];
  states: KeptPart[];
}

const PART = { acronym: true, title: true } as const;

/**
 * M74-T4a (everything by id): an App's data types, their fields and their stages' states, each with an id held by what
 * refers to it, an acronym (the key the App's text names it by, unique in its App or type, never changed) and a title.
 * They follow the App's current version (`keep`, by each save of it); the only code that queries their tables.
 */
export const appTypes = {
  kind: "type" as const,

  /** The App's types, with their fields and states, each by acronym: an order that is always the same. */
  async list(db: Db, owner: Owner, app: StormSignature<"app">): Promise<KeptType[]> {
    const { appId } = await apps.get(db, owner, app, { select: { appId: true } });
    const rows = await db.appType.findMany({
      where: { appId },
      orderBy: { acronym: "asc" },
      select: {
        typeId: true,
        ...PART,
        fields: { select: { fieldId: true, ...PART }, orderBy: { acronym: "asc" } },
        states: { select: { stateId: true, ...PART }, orderBy: { acronym: "asc" } },
      },
    });
    return rows.map((t) => ({
      id: t.typeId,
      acronym: t.acronym,
      title: t.title,
      fields: t.fields.map((f) => ({ id: f.fieldId, acronym: f.acronym, title: f.title })),
      states: t.states.map((s) => ({ id: s.stateId, acronym: s.acronym, title: s.title })),
    }));
  },

  /**
   * M74-T5b1: the ids of the App's types, fields and states by their acronyms: taken once by what reads or writes its
   * data, and passed on (the data resolvers take ids only). `held` (M74-T5c): the ids a pipeline's version holds, which
   * a run takes only while they are still those (`AppPartIds`).
   */
  async ids(db: Db, owner: Owner, app: StormSignature<"app">, held?: Readonly<Record<string, HeldTypeIds>>): Promise<AppPartIds> {
    const { appId } = await apps.get(db, owner, app, { select: { appId: true } });
    return new AppPartIds(appId, await appTypes.list(db, owner, { kind: "app", id: appId }), held);
  },

  /** The type a lookup names: by id, by acronym in its App, or by the title one type of it has. */
  async find(db: Db, owner: Owner, lookup: StormLookup<"type">): Promise<KeptPart> {
    const rows = await db.appType.findMany({
      where: { app: ownerWhere(owner), ...("id" in lookup ? { typeId: lookup.id } : { appId: lookup.scope.appId }) },
      select: { typeId: true, ...PART },
    });
    return resolveIn(lookup, rows.map((r) => ({ id: r.typeId, acronym: r.acronym, title: r.title })));
  },
  tryFind: (db: Db, owner: Owner, lookup: StormLookup<"type">) => orNull(appTypes.find(db, owner, lookup)),

  /** A field a lookup names: by id, by acronym in its type, or by the title one field of it has. */
  async findField(db: Db, owner: Owner, lookup: StormLookup<"field">): Promise<KeptPart> {
    const rows = await db.appField.findMany({
      where: { type: { app: ownerWhere(owner) }, ...("id" in lookup ? { fieldId: lookup.id } : { typeId: lookup.scope.typeId }) },
      select: { fieldId: true, ...PART },
    });
    return resolveIn(lookup, rows.map((r) => ({ id: r.fieldId, acronym: r.acronym, title: r.title })));
  },

  /** A state a lookup names: by id, by acronym in its type, or by the title one state of it has. */
  async findState(db: Db, owner: Owner, lookup: StormLookup<"stage">): Promise<KeptPart> {
    const rows = await db.appState.findMany({
      where: { type: { app: ownerWhere(owner) }, ...("id" in lookup ? { stateId: lookup.id } : { typeId: lookup.scope.typeId }) },
      select: { stateId: true, ...PART },
    });
    return resolveIn(lookup, rows.map((r) => ({ id: r.stateId, acronym: r.acronym, title: r.title })));
  },

  /**
   * After a save of the App, its types, fields and states as its current version has them: a new acronym gets a new
   * id, a kept one keeps its own (its title as written now), and one removed goes, for good: written again later, it is
   * a new one.
   */
  async keep(db: Db, owner: Owner, app: StormSignature<"app">, parts: readonly AppTypePart[]): Promise<void> {
    const { appId } = await apps.get(db, owner, app, { select: { appId: true } });
    await db.appType.deleteMany({ where: { appId, acronym: { notIn: parts.map((p) => p.acronym) } } });
    for (const part of parts) {
      const { typeId } = await db.appType.upsert({
        where: { appId_acronym: { appId, acronym: part.acronym } },
        create: { appId, acronym: part.acronym, title: part.title },
        update: { title: part.title },
        select: { typeId: true },
      });
      await db.appField.deleteMany({ where: { typeId, acronym: { notIn: part.fields.map((f) => f.acronym) } } });
      for (const field of part.fields) {
        await db.appField.upsert({ where: { typeId_acronym: { typeId, acronym: field.acronym } }, create: { typeId, acronym: field.acronym, title: field.title }, update: { title: field.title } });
      }
      await db.appState.deleteMany({ where: { typeId, acronym: { notIn: part.states.map((s) => s.acronym) } } });
      for (const state of part.states) {
        await db.appState.upsert({ where: { typeId_acronym: { typeId, acronym: state.acronym } }, create: { typeId, acronym: state.acronym, title: state.title }, update: { title: state.title } });
      }
    }
  },
};
