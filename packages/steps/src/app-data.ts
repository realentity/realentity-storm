import {
  deleteAt,
  entityValueAt,
  FILE_KINDS,
  fieldValue,
  isRefField,
  isTextList,
  pageKind,
  setAt,
  type AppDefinition,
  type DataChoiceView,
  type DataChoices,
  type DataType,
  type EntityField,
} from "@realentity/storm-shared";
import { appChanges } from "./app-diff";

/** A saved entity, as it is stored: what pipelines wrote, what the user did, its stage and when it reached each. */
export interface StoredItem {
  id: string;
  type: string;
  key: string;
  value: Record<string, unknown>;
  mine: Record<string, unknown>;
  stage: string | null;
  stageDates: Record<string, string>;
}

/** An App's saved data, read only as much at a time as fits in memory, however much there is. */
export interface StoredData {
  /** How many entities each of these types has, those no longer in their source too; none: not named. */
  counts(types: readonly string[]): Promise<Map<string, number>>;
  /** How many files the entities of these types have, by field. */
  fileCounts(types: readonly string[]): Promise<{ type: string; field: string; count: number }[]>;
  /** Every entity of a type once, a batch at a time; one that was read may be changed before the next batch. */
  batches(type: string): AsyncIterable<StoredItem[]>;
  /** The files of these entities' field. */
  filesOf(type: string, field: string, keys: readonly string[]): Promise<{ id: string; key: string }[]>;
}

/** A file that goes with its entity's value to another field. */
export interface MovedFile {
  id: string;
  key: string;
  field: string;
  to: string;
}

/** What a save of an App does to its data: what it asks first, what it says, and what is done once that is agreed. */
export interface DataPlan {
  /** What the user has to choose before the rest can be said for sure: nothing is written while there is any. */
  ask: DataChoiceView[];
  /** Everything it removes, and what happens to the saved data, a line each; what isn't chosen yet says so. */
  lines: string[];
  /** Whether any of them deletes something. */
  deletes: boolean;
  /** The version before, with the types that were moved under their new names. */
  before: AppDefinition;
  /** First: each of these types' entities changed (`changeItems`), and what was seen of them, to be seen again. */
  changes: { change: TypeChange; seen: Seen }[];
  /** Then: a removed field's files that are no entity's, to the field its values went to; the others still there go. */
  fileFields: { type: string; field: string; to: string | null }[];
  /** Then: types whose entities and files go to another, by the names they have until then. */
  movedTypes: { from: string; to: string }[];
  /** Last: types whose entities and files are all deleted. */
  deletedTypes: string[];
}

/** An entity while it is changed: copied the first time, so nothing given is changed. */
interface Item extends StoredItem {
  changed: boolean;
}

/** What happens to the data of a type's changed parts ("field size", "key"): its lines, from the change's own. */
type Effects = Map<string, (line: string) => string[]>;

/** What was seen of a type's entities: how many of each, never the entities. */
export class Seen {
  private readonly counts = new Map<string, number>();

  add(what: string, by = 1): void {
    if (by > 0) this.counts.set(what, this.of(what) + by);
  }

  of(what: string): number {
    return this.counts.get(what) ?? 0;
  }

  same(other: Seen): boolean {
    return this.counts.size === other.counts.size && [...this.counts].every(([what, n]) => other.of(what) === n);
  }
}

/** A value that stays in no field, so its files go: which of them are kept, as another part of it moved. */
interface Lost {
  how: "unfit" | "taken";
  field: string;
  key: string;
  kept: Set<string>;
}

/**
 * M72-T7: the types whose entities and files `planData` needs: what the changes are about, and, when a type goes, those
 * added, as its entities may move only to one that has none.
 */
export function typesTouched(before: AppDefinition, after: AppDefinition): string[] {
  const changes = appChanges(before, after);
  const removes = changes.some((c) => c.kind === "remove" && c.part?.of === "type");
  return [...new Set(changes.flatMap((c) => (c.type && c.part && (c.kind !== "add" || (removes && c.part.of === "type")) ? [c.type] : [])))];
}

/**
 * M72-T7: what a version of an App does to its data. Reads only, a batch at a time: once for what can be offered, then,
 * by what was chosen, through the steps that will change it (`changeItems`), only counting: what is said is what is
 * done. What a removed field, type or stage holds is deleted, or moved to one added in the same version, as the user
 * chooses (`choices`, by each question's id: where it moves, or null to delete it); a removed stage's entities are
 * always moved. A choice that wasn't offered is no choice: it is asked again.
 */
export async function planData(before: AppDefinition, after: AppDefinition, data: StoredData, choices: DataChoices, now: string): Promise<DataPlan> {
  const types = typesTouched(before, after);
  const planner = new Planner(before, after, await data.counts(types), await data.fileCounts(types), choices, now);
  return planner.plan(data);
}

/**
 * Every entity of a type through its change, a batch at a time: `write` is given those that changed, and their files
 * that move. What was seen of them is given back, the same whoever reads the same entities.
 */
export async function changeItems(
  change: TypeChange,
  data: Pick<StoredData, "batches" | "filesOf">,
  write?: (items: StoredItem[], files: MovedFile[]) => Promise<void>,
): Promise<Seen> {
  const seen = new Seen();
  for await (const batch of data.batches(change.stored)) {
    const [items, files, lost]: [StoredItem[], MovedFile[], Lost[]] = [[], [], []];
    for (const stored of batch) {
      const { changed, ...item } = change.item(stored, seen, files, lost);
      if (changed && write) items.push(item);
    }
    for (const field of new Set(lost.map((l) => l.field))) {
      const of = lost.filter((l) => l.field === field);
      const held = await data.filesOf(change.stored, field, [...new Set(of.map((l) => l.key))]);
      for (const { how, key, kept } of of) seen.add(`${how} files ${field}`, held.filter((f) => f.key === key && !kept.has(f.id)).length);
    }
    if (write && (items.length > 0 || files.length > 0)) await write(items, files);
  }
  return seen;
}

/** What a version does to each entity of a type both versions have; by itself, so in batches of any size. */
export class TypeChange {
  readonly removed: string[];
  /** Where the values of a removed field go; not here: they are deleted. */
  readonly moves = new Map<string, string>();
  /** Where a removed stage's entities or dates go, null when its dates are deleted; not here: not chosen yet. */
  readonly stateMoves = new Map<string, string | null>();
  private readonly old: Record<string, EntityField>;
  private readonly fresh: Record<string, EntityField>;
  private readonly addedFields: string[];
  private readonly removedStates: string[];
  private readonly addedStates: string[];
  /** Said instead of what is done, until it is chosen. */
  private readonly undecided = new Map<string, DataChoiceView>();

  constructor(
    readonly name: string,
    /** Its name in the version before, where its entities still are. */
    readonly stored: string,
    private readonly was: DataType,
    private readonly now: DataType,
    private readonly changedFields: string[],
    private readonly at: string,
  ) {
    [this.old, this.fresh] = [written(was), written(now)];
    this.removed = Object.keys(this.old).filter((field) => !Object.hasOwn(this.fresh, field));
    this.addedFields = Object.keys(this.fresh).filter((field) => !Object.hasOwn(this.old, field));
    const [states, left] = [was.stages?.states ?? [], now.stages?.states ?? []];
    this.removedStates = now.stages ? states.filter((state) => !left.includes(state)) : [];
    this.addedStates = left.filter((state) => !states.includes(state));
  }

  /** Sealed for where they were, and only the worker can open them: they can't go to another type. */
  get unmovable(): string[] {
    return this.name === this.stored ? [] : Object.keys(this.was.fields).filter((field) => this.was.fields[field].encrypted);
  }

  /** Whether what it does depends on its entities at all. */
  get needsItems(): boolean {
    const stages = this.removedStates.length > 0 || (this.was.stages !== undefined && !this.now.stages);
    return stages || this.unmovable.length > 0 || this.removed.length > 0 || this.changedFields.length > 0 || this.was.key !== this.now.key;
  }

  /** Whether there is anything to choose, for which its entities are read first. */
  get asks(): boolean {
    return this.removed.length > 0 || this.removedStates.length > 0;
  }

  /** What can be offered depends on: which parts have anything, and which fields can take one of their values. */
  look(stored: StoredItem, seen: Seen): void {
    const item = this.opened(stored);
    for (const field of this.removed) {
      const values = this.parts(item, field).filter(has);
      if (values.length === 0) continue;
      seen.add(`value ${field}`);
      for (const to of this.addedFields) {
        const fit = `fit ${field} ${to}`;
        if (seen.of(fit) === 0 && takes(this.old[field], this.fresh[to]) === undefined && values.some((v) => fitted(this.fresh[to], v) !== undefined)) seen.add(fit);
      }
    }
    for (const state of this.removedStates) {
      if (this.isIn(item, state)) seen.add(`in ${state}`);
      if (Object.hasOwn(item.stageDates, state)) seen.add(`dated ${state}`);
    }
  }

  /** What is done with what was seen, as `choose` says for each question (undefined: not chosen yet). */
  decide(seen: Seen, choose: (question: DataChoiceView, taken?: ReadonlySet<string>) => string | null | undefined): void {
    for (const field of this.removed) {
      const values = seen.of(`value ${field}`);
      const to = this.addedFields
        .filter((a) => takes(this.old[field], this.fresh[a]) ?? seen.of(`fit ${field} ${a}`) > 0)
        .map((a) => ({ value: a, label: `${this.name}.${a}` }));
      if (values === 0 || to.length === 0) continue;
      const question = {
        id: `${this.name}.${field}`,
        line: `${this.name}.${field} removed: ${count(values)} ${values === 1 ? "has" : "have"} a value`,
        them: "the values",
        to,
        canDelete: true,
      };
      const chosen = choose(question, new Set(this.moves.values()));
      if (chosen === undefined) this.undecided.set(`field ${field}`, question);
      else if (chosen !== null) this.moves.set(field, chosen);
    }
    for (const state of this.removedStates) {
      const [inIt, dated] = [seen.of(`in ${state}`), seen.of(`dated ${state}`)];
      const options = inIt > 0 ? this.now.stages!.states : this.addedStates;
      const id = `${this.name} stage ${state}`;
      const question = {
        id,
        ...(inIt > 0
          ? { line: `${id} removed: ${count(inIt)} ${inIt === 1 ? "is" : "are"} in it`, them: "them", canDelete: false }
          : { line: `${id} removed: ${count(dated)} ${dated === 1 ? "has" : "have"} the date it was reached`, them: "the dates", canDelete: true }),
        to: options.map((to) => ({ value: to, label: to })),
      };
      const chosen = (inIt === 0 && dated === 0) || options.length === 0 ? null : choose(question);
      if (chosen === undefined) this.undecided.set(`state ${state}`, question);
      else this.stateMoves.set(state, chosen);
    }
  }

  /** An entity as it will be, under the type's new name, and whether that changes what it holds. */
  item(stored: StoredItem, seen: Seen, files: MovedFile[], lost: Lost[]): Item {
    const item = this.opened(stored, seen);
    this.changeFields(item, seen, files, lost);
    for (const field of this.changedFields) this.changeField(item, field, seen);
    // A key renamed with its values: they are still the items' keys, so one saved again is found by them.
    if (this.was.key !== this.now.key && (Object.hasOwn(this.now.fields, this.was.key) || String(entityValueAt(item.value, this.now.key)) !== item.key)) {
      seen.add("other key");
    }
    if (this.was.stages && !this.now.stages && (item.stage !== null || Object.keys(item.stageDates).length > 0)) {
      Object.assign(edited(item), { stage: null, stageDates: {} });
      seen.add("stages");
    }
    this.moveStates(item, seen);
    return item;
  }

  /** What was done, by what was seen: the lines of each changed part; `files`: how many each field has. */
  effects(seen: Seen, items: number, files: (field: string) => number, deleted: (line: string) => string): Effects {
    const said: Effects = new Map();
    for (const field of this.removed) {
      const values = seen.of(`value ${field}`);
      if (values === 0) continue;
      const to = this.moves.get(field);
      if (to !== undefined) {
        const lines = this.moved(field, to, seen, deleted);
        said.set(`field ${field}`, () => lines);
      } else if (!this.undecided.has(`field ${field}`)) {
        const what = this.old[field].encrypted ? "encrypted values" : "values";
        said.set(`field ${field}`, after(deleted(`${what} of ${count(values)} deleted permanently${withFiles(files(field))}`)));
      }
    }
    for (const field of this.changedFields) {
      const [unfit, points] = [seen.of(`no longer fits ${field}`), seen.of(`points ${field}`)];
      const effects = [
        ...(unfit > 0 ? [`${count(unfit)} ${unfit === 1 ? "has" : "have"} a value that no longer fits`] : []),
        ...(points > 0 ? [`${count(points)} ${points === 1 ? "points" : "point"} at ${this.was.fields[field].to}, not ${this.now.fields[field].to}`] : []),
      ];
      if (effects.length > 0) said.set(`field ${field}`, after(effects.join("; ")));
    }
    if (seen.of("other key") > 0) {
      said.set("key", after(`${count(items)} ${items === 1 ? "keeps its" : "keep their"} old key: one saved again may be added a second time`));
    }
    const staged = seen.of("stages");
    if (staged > 0) said.set("stages", after(deleted(`the stage and stage dates of ${count(staged)} deleted permanently`)));
    for (const [state, to] of this.stateMoves) {
      const [inIt, dated] = [seen.of(`in ${state}`), seen.of(`dated ${state}`)];
      const dates = `the date ${count(dated)} reached it`;
      const effects = [
        ...(inIt > 0 ? [`${count(inIt)} moved to ${to}`] : []),
        ...(dated > 0 ? [this.isNew(to) ? `${dates} moved to ${to}` : deleted(`${dates} deleted permanently`)] : []),
      ];
      if (effects.length > 0) said.set(`state ${state}`, after(effects.join("; ")));
    }
    for (const [part, question] of this.undecided) said.set(part, () => [undecidedLine(question)]);
    return said;
  }

  private moved(field: string, to: string, seen: Seen, deleted: (line: string) => string): string[] {
    const arrow = `${this.name}.${field} → ${this.name}.${to}:`;
    const [moved, unfit, taken] = ["moved", "unfit", "taken"].map((how) => seen.of(`${how} ${field}`));
    const gone = (how: Lost["how"]) => withFiles(seen.of(`${how} files ${field}`));
    return [
      ...(moved > 0 ? [`${arrow} values of ${count(moved)} moved`] : []),
      ...(unfit > 0 ? [deleted(`${arrow} values of ${count(unfit)} don't fit, deleted permanently${gone("unfit")}`)] : []),
      ...(taken > 0
        ? [deleted(`${arrow} ${count(taken)} already ${taken === 1 ? "has a value there; its old value is" : "have a value there; their old values are"} deleted permanently${gone("taken")}`)]
        : []),
    ];
  }

  /** The entity under the type's new name, without the encrypted values that can't go there. */
  private opened(stored: StoredItem, seen?: Seen): Item {
    const item: Item = { ...stored, type: this.name, changed: false };
    for (const field of this.unmovable) {
      if (!has(item.value[field]) && !has(item.mine[field])) continue;
      delete edited(item).value[field];
      delete item.mine[field];
      seen?.add(`unmovable ${field}`);
    }
    return item;
  }

  /** A removed field's values: what a pipeline wrote, what the user set. */
  private parts(item: Item, field: string): [unknown, unknown] {
    return [entityValueAt(item.value, field), own(item.mine, field)];
  }

  /** The removed fields: all read first, then all deleted, then moved, so one may take another's place. */
  private changeFields(item: Item, seen: Seen, files: MovedFile[], lost: Lost[]): void {
    const read = this.removed.map((field) => ({ field, parts: this.parts(item, field) }));
    for (const { field, parts } of read) if (parts.some((p) => p !== undefined)) removeField(item, field, Object.keys(this.now.fields));
    for (const { field, parts } of read) {
      if (!parts.some(has)) continue;
      seen.add(`value ${field}`);
      const to = this.moves.get(field);
      if (to !== undefined) this.moveField(item, field, to, parts, seen, files, lost);
    }
  }

  private moveField(item: Item, field: string, to: string, [pipelines, users]: [unknown, unknown], seen: Seen, files: MovedFile[], lost: Lost[]): void {
    const { key } = item;
    const lose = (how: Lost["how"], kept = new Set<string>()) => {
      seen.add(`${how} ${field}`);
      lost.push({ how, field, key, kept });
    };
    if (has(valueOf(item, to))) {
      lose("taken");
      return;
    }
    const target = this.fresh[to];
    const [fromPipeline, fromUser] = [pipelines, users].map((value) => (has(value) ? fitted(target, value) : undefined));
    const kept = fileIds([fromPipeline, fromUser]);
    if ((has(pipelines) && fromPipeline === undefined) || (has(users) && fromUser === undefined)) lose("unfit", kept);
    if (fromPipeline === undefined && fromUser === undefined) return;
    seen.add(`moved ${field}`);
    edited(item);
    if (fromUser !== undefined) item.mine[to] = fromUser;
    if (fromPipeline !== undefined) {
      // A field of mine: pipelines don't keep what they wrote there, so it becomes the user's where they have nothing.
      if (target.mine && fromUser === undefined) item.mine[to] = fromPipeline;
      else setAt(item.value, to, fromPipeline);
    }
    for (const id of kept) files.push({ id, key, field, to });
  }

  /** A field both versions have: the values a kind or a target changed doesn't fit; one that becomes mine keeps its values. */
  private changeField(item: Item, field: string, seen: Seen): void {
    const [was, now] = [this.was.fields[field], this.now.fields[field]];
    if (!this.was.mine && !this.now.mine && !was.mine && now.mine) {
      const value = entityValueAt(item.value, field);
      if (has(value) && !has(own(item.mine, field))) {
        const { mine } = edited(item);
        deleteAt(item.value, field);
        pruneAbove(item.value, field);
        mine[field] = value;
      }
    }
    const value = valueOf(item, field);
    if (!has(value)) return;
    // Only what fitted before: what never did isn't this change's.
    if (fits(was, value) && !fits(now, value)) seen.add(`no longer fits ${field}`);
    if (was.to && now.to && was.to !== now.to) seen.add(`points ${field}`);
  }

  /** The removed stages: which it is in is seen first, so one moved into another isn't moved twice. */
  private moveStates(item: Item, seen: Seen): void {
    const read = this.removedStates.map((state) => ({ state, inIt: this.isIn(item, state), date: own(item.stageDates, state) as string | undefined }));
    for (const { state, inIt, date } of read) {
      if (inIt) seen.add(`in ${state}`);
      if (date !== undefined) seen.add(`dated ${state}`);
      const to = this.stateMoves.get(state);
      if (to === undefined) continue;
      if (date !== undefined) {
        delete edited(item).stageDates[state];
        // Only to a new one: to one that was there, all that ever reached this one would count as having reached that.
        if (to !== null && this.isNew(to) && !(item.stageDates[to] < date)) item.stageDates[to] = date;
      }
      if (inIt && to !== null) {
        edited(item).stage = to;
        item.stageDates[to] ??= this.at;
      }
    }
  }

  private isIn(item: StoredItem, state: string): boolean {
    return (item.stage ?? this.was.stages!.initial) === state;
  }

  private isNew(state: string | null): boolean {
    return state !== null && this.addedStates.includes(state);
  }
}

class Planner {
  private readonly typeAsk: DataChoiceView[] = [];
  private readonly ask: DataChoiceView[] = [];
  private deletes = false;

  constructor(
    private readonly before: AppDefinition,
    private readonly after: AppDefinition,
    private readonly counts: ReadonlyMap<string, number>,
    private readonly files: readonly { type: string; field: string; count: number }[],
    private readonly choices: DataChoices,
    private readonly now: string,
  ) {}

  async plan(data: StoredData): Promise<DataPlan> {
    const renamed = this.moveTypes();
    const before = withTypesRenamed(this.before, renamed);
    const undecided = new Map(this.typeAsk.map((a) => [a.id, a]));
    const all = appChanges(before, this.after);
    const typeChanges = this.typeChanges(before, all, renamed);

    const changes: DataPlan["changes"] = [];
    for (const change of typeChanges) {
      const found = new Seen();
      if (change.asks) for await (const batch of data.batches(change.stored)) for (const item of batch) change.look(item, found);
      change.decide(found, (question, taken) => this.chosen(question, this.ask, taken));
    }
    for (const change of typeChanges) changes.push({ change, seen: await changeItems(change, data) });

    const deleted = (line: string) => {
      this.deletes = true;
      return line;
    };
    const lines: string[] = [];
    for (const [from, to] of renamed) {
      lines.push(`type ${from} → ${to}: ${count(this.countOf(from))} moved`);
      const { change, seen } = changes.find((c) => c.change.stored === from) ?? {};
      for (const field of change?.unmovable ?? []) {
        const holding = seen!.of(`unmovable ${field}`);
        if (holding > 0) lines.push(deleted(`${to}.${field}: encrypted values of ${count(holding)} deleted permanently, as they can't be moved`));
      }
    }
    const about = new Map(
      changes.map(({ change, seen }) => [change.name, change.effects(seen, this.countOf(change.stored), (field) => this.filesOf(change.stored, field), deleted)]),
    );
    const deletedTypes: string[] = [];
    for (const change of all) {
      if (change.kind === "add") continue;
      const { part, type: name, line } = change;
      if (!part || !name) {
        if (change.kind === "remove") lines.push(line);
      } else if (part.of === "type") {
        const asked = undecided.get(`type ${name}`);
        if (asked) {
          lines.push(undecidedLine(asked));
          continue;
        }
        deletedTypes.push(name);
        const items = this.countOf(name);
        lines.push(items === 0 ? line : deleted(`${line}: ${count(items)} deleted permanently${withFiles(this.filesOf(name))}`));
      } else {
        const effects = about.get(name)?.get("name" in part ? `${part.of} ${part.name}` : part.of);
        if (effects) lines.push(...effects(line));
        else if (change.kind === "remove") lines.push(line);
      }
    }
    return {
      ask: this.typeAsk.length > 0 ? this.typeAsk : this.ask,
      lines,
      deletes: this.deletes,
      before,
      changes,
      fileFields: typeChanges.flatMap((change) => change.removed.map((field) => ({ type: change.stored, field, to: change.moves.get(field) ?? null }))),
      movedTypes: [...renamed].map(([from, to]) => ({ from, to })),
      deletedTypes,
    };
  }

  /** The types both versions have whose entities are to be read. */
  private typeChanges(before: AppDefinition, changes: ReturnType<typeof appChanges>, renamed: ReadonlyMap<string, string>): TypeChange[] {
    const storedAs = new Map([...renamed].map(([from, to]) => [to, from]));
    return [...new Set([...changes.flatMap((c) => (c.type && c.part ? [c.type] : [])), ...storedAs.keys()])]
      .filter((name) => Object.hasOwn(before.types, name) && Object.hasOwn(this.after.types, name))
      .map((name) => {
        const fields = changes.flatMap((c) => (c.kind === "change" && c.type === name && c.part?.of === "field" ? [c.part.name] : []));
        return new TypeChange(name, storedAs.get(name) ?? name, before.types[name], this.after.types[name], fields, this.now);
      })
      .filter((change) => change.needsItems);
  }

  /** The types whose entities go to one added, by where they go. */
  private moveTypes(): Map<string, string> {
    const removed = Object.keys(this.before.types).filter((name) => !Object.hasOwn(this.after.types, name));
    const free = Object.keys(this.after.types).filter((name) => !Object.hasOwn(this.before.types, name) && this.countOf(name) === 0);
    const renamed = new Map<string, string>();
    for (const name of removed) {
      const items = this.countOf(name);
      if (items === 0 || free.length === 0) continue;
      const question = { id: `type ${name}`, line: `type ${name} removed: ${count(items)}`, them: "them", to: free.map((to) => ({ value: to, label: to })), canDelete: true };
      const chosen = this.chosen(question, this.typeAsk, new Set(renamed.values()));
      if (typeof chosen === "string") renamed.set(name, chosen);
    }
    return renamed;
  }

  /** What the user chose of what is offered: where it moves, null to delete it; undefined (and asked) when nothing is. */
  private chosen(question: DataChoiceView, ask: DataChoiceView[], taken: ReadonlySet<string> = new Set()): string | null | undefined {
    const choice = own(this.choices, question.id) as string | null | undefined;
    if (choice === null && question.canDelete) return null;
    if (typeof choice === "string" && !taken.has(choice) && question.to.some((t) => t.value === choice)) return choice;
    ask.push(question);
    return undefined;
  }

  private countOf(type: string): number {
    return this.counts.get(type) ?? 0;
  }

  /** How many files a type's entities have, in one field when given. */
  private filesOf(type: string, field?: string): number {
    return this.files.filter((f) => f.type === type && (field === undefined || f.field === field)).reduce((sum, f) => sum + f.count, 0);
  }
}

/** The version with these types under their new names, wherever it names them. */
function withTypesRenamed(app: AppDefinition, renamed: ReadonlyMap<string, string>): AppDefinition {
  if (renamed.size === 0) return app;
  const name = (type: string) => renamed.get(type) ?? type;
  const pointed = (type: DataType): DataType => ({
    ...type,
    fields: Object.fromEntries(Object.entries(type.fields).map(([f, field]) => [f, field.to ? { ...field, to: name(field.to) } : field])),
  });
  return {
    ...app,
    types: Object.fromEntries(Object.entries(app.types).map(([type, definition]) => [name(type), pointed(definition)])),
    pages: app.pages.map((page) => {
      const [kind, type] = pageKind(page);
      return { ...page, [kind]: name(type) };
    }),
  };
}

/** One line: what happens, after the change. */
function after(effect: string): (line: string) => string[] {
  return (line) => [`${line}: ${effect}`];
}

/**
 * Whether a field may take another's values: never an encrypted one's, nor a credential for another host. Undefined:
 * when at least one of them fits.
 */
function takes(from: EntityField, to: EntityField): boolean | undefined {
  if (from.encrypted) return false;
  if (from.type === "credential" || to.type === "credential") return from.type === to.type && from.for === to.for;
  if (FILE_KINDS.includes(from.type) || FILE_KINDS.includes(to.type)) return from.type === to.type || (from.type === "image" && to.type === "file");
  if (isRefField(from) || isRefField(to)) return from.type === to.type && from.of === to.of && from.to === to.to;
  return undefined;
}

/**
 * A value as another field keeps it, undefined when it doesn't fit. As it is, never cut short: only a number, an amount,
 * a yes or no and an enum are read as theirs, and a number as text.
 */
function fitted(field: EntityField, value: unknown): unknown {
  if (!fits(field, value)) return undefined;
  if (field.type === "text" || field.type === "longtext") return typeof value === "number" ? String(value) : value;
  if (!["number", "money", "yesno", "enum"].includes(field.type)) return value;
  const read = fieldValue(field, value);
  return read.ok ? read.value : undefined;
}

function fits(field: EntityField, value: unknown): boolean {
  // One value saved before the field was a list of text is read as a list of it (M65).
  return (isTextList(field) && typeof value === "string") || fieldValue(field, value).ok;
}

/** A type's fields as written: without its stage's own, which its stages say. */
function written(type: DataType): Record<string, EntityField> {
  return Object.fromEntries(Object.entries(type.fields).filter(([name]) => name !== type.stages?.field));
}

/** The item to change, its own copies of what it holds. */
function edited(item: Item): Item {
  if (!item.changed) Object.assign(item, { changed: true, value: structuredClone(item.value), mine: { ...item.mine }, stageDates: { ...item.stageDates } });
  return item;
}

/** A field's values gone, but for what a field there is now names in it: address goes, address.city stays. */
function removeField(item: Item, field: string, fields: string[]): void {
  edited(item);
  delete item.mine[field];
  const kept = fields.filter((f) => f.startsWith(`${field}.`)).map((f) => [f, entityValueAt(item.value, f)] as const);
  deleteAt(item.value, field);
  pruneAbove(item.value, field);
  for (const [path, value] of kept) if (value !== undefined) setAt(item.value, path, value);
}

/** What held a nested field and is empty without it goes too. */
function pruneAbove(value: Record<string, unknown>, path: string): void {
  for (let end = path.lastIndexOf("."); end > 0; end = path.lastIndexOf(".", end - 1)) {
    const holder = entityValueAt(value, path.slice(0, end));
    if (!holder || typeof holder !== "object" || Array.isArray(holder) || Object.keys(holder).length > 0) return;
    deleteAt(value, path.slice(0, end));
  }
}

/** A field's value as it is shown: the user's over what a pipeline wrote. */
function valueOf(item: StoredItem, field: string): unknown {
  return Object.hasOwn(item.mine, field) ? item.mine[field] : entityValueAt(item.value, field);
}

function own(record: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(record, name) ? record[name] : undefined;
}

function has(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
}

function fileIds(values: unknown[]): Set<string> {
  return new Set(values.flatMap((v) => (v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" ? [(v as { id: string }).id] : [])));
}

/** "; Save asks…": what is said before the user chooses, as the builder's check says it. */
function undecidedLine({ line, them, to, canDelete }: DataChoiceView): string {
  if (!canDelete) return `${line}; Save asks which stage they move to`;
  return `${line}; Save asks whether to move ${them.replace(/^the /, "these ")} to ${to.map((t) => t.label).join(" or ")}, or delete them`;
}

function count(items: number): string {
  return items === 1 ? "1 item" : `${items} items`;
}

/** ", with 2 files": those of entities. */
function withFiles(files: number): string {
  return files === 0 ? "" : `, with ${files === 1 ? "1 file" : `${files} files`}`;
}
