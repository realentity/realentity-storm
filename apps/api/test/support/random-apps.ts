import { AppDefinitionSchema } from "@realentity/storm-shared";
import { exampleFiles } from "@realentity/storm-shared/example-files";
import { parse } from "yaml";
import { type AppSpec, type FieldSpec, type ItemRow, type Json, type TypeSpec } from "./data-check";

/** M72-T7d, used again in T7e: random numbers that are the same for the same seed (mulberry32), so a failure can be run again. */
export class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  below(n: number): number {
    return Math.floor(this.next() * n);
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(of: readonly T[]): T {
    return of[this.below(of.length)];
  }
}

const TYPES = ["bill", "client", "job", "note", "task_item"];
// Nested ones, and what would hold them: never both in one version, but one in the next of the other.
const FIELDS = ["alpha", "beta", "gamma", "delta", "box", "box.one", "box.two", "box.in.deep", "bag", "bag.one"];
const STATES = ["new", "open", "sent", "paid", "done", "lost"];
const WORDS = ["low", "mid", "high", "yes", "no"];
const KINDS = [
  ...(["text", "text", "text", "longtext", "number", "money", "date", "datetime", "yesno", "enum", "email", "url"] as const),
  ...(["list", "any", "refs", "refs", "ref", "ref", "file", "file", "image", "credential"] as const),
];
const HOSTS = ["api.example.com", "mail.example.com"];

/** The types of each example App, as its file has them; without its pages and pipelines, which have no data. */
export function exampleTypes(): AppSpec[] {
  return Object.values(exampleFiles()).flatMap((text) => {
    const { app, types } = parse(text) as { app: { title?: string }; types?: AppSpec["types"] };
    if (!types || Object.keys(types).length === 0) return [];
    // Only a list that adds items by hand may need one of mine, and the pages are left out; it changes no data.
    for (const type of Object.values(types)) for (const field of Object.values(type.fields)) if (field.mine) delete field.required;
    const title = app.title ?? "";
    AppDefinitionSchema.parse({ title, types, pages: [] });
    return [{ name: title, types }];
  });
}

/** Made by the same rules as a version the user would write; made again when Storm wouldn't take it. */
export class RandomApps {
  private made = 0;

  constructor(readonly random: Random) {}

  app(name: string): AppSpec {
    return this.valid(() => {
      const types: Record<string, TypeSpec> = {};
      for (let n = 1 + this.random.below(3); n > 0; n--)
        types[this.random.pick(TYPES)] = { key: "id", fields: { id: { type: "text", required: true } } };
      for (const type of Object.values(types)) {
        for (let n = 2 + this.random.below(5); n > 0; n--) this.addField(type, Object.keys(types));
        if (this.random.chance(0.6)) type.stages = this.stages();
      }
      for (const type of Object.values(types)) if (this.random.chance(0.25)) this.makeMine(type);
      return { name, types };
    });
  }

  /** The next version: one to five changes, some of which undo each other. */
  next(app: AppSpec): AppSpec {
    return this.valid(() => {
      const next = structuredClone(app);
      for (let n = 1 + this.random.below(5); n > 0; n--) this.change(next);
      return next;
    });
  }

  private valid(make: () => AppSpec): AppSpec {
    for (let tries = 0; tries < 500; tries++) {
      const app = make();
      if (AppDefinitionSchema.safeParse({ title: app.name, types: app.types, pages: [] }).success) return app;
    }
    throw new Error("No valid App after 500 tries");
  }

  private field(types: string[]): FieldSpec {
    const kind = this.random.pick(KINDS);
    const mine = this.random.chance(0.25) ? { mine: true } : {};
    if (kind === "refs") return { type: "list", of: "ref", to: this.random.pick(types), ...mine };
    if (kind === "ref") return { type: "ref", to: this.random.pick(types), ...mine };
    if (kind === "credential") return { type: kind, for: this.random.pick(HOSTS) };
    if (kind === "any") return { type: "list", ...mine };
    if (kind === "list") return { type: "list", of: "text", ...mine };
    if (kind === "enum") return { type: "enum", values: WORDS.filter((_, i) => i === 0 || this.random.chance(0.6)), ...mine };
    if ((kind === "text" || kind === "longtext") && this.random.chance(0.4)) return { type: kind, encrypted: true, ...mine };
    return { type: kind, ...mine };
  }

  /** A credential is only on a type of mine: on another, something else. */
  private addField(type: TypeSpec, types: string[]): void {
    const field = this.field(types);
    type.fields[this.random.pick(FIELDS)] ??= field.type === "credential" && !type.mine ? { type: "text" } : field;
  }

  private makeMine(type: TypeSpec): void {
    type.mine = true;
    for (const field of FIELDS.slice(0, 4))
      if (this.random.chance(0.3)) type.fields[field] = { type: "credential", for: this.random.pick(HOSTS) };
  }

  private stages(): TypeSpec["stages"] {
    const states = STATES.filter(() => this.random.chance(0.6));
    const all = states.length < 2 ? STATES.slice(0, 2) : states;
    return this.withMoves(all, this.random.pick(all));
  }

  private withMoves(states: string[], initial: string): TypeSpec["stages"] {
    return { field: "status", initial, states, moves: [{ from: states[0], to: [states[1]] }] };
  }

  private change(app: AppSpec): void {
    const { random } = this;
    const names = Object.keys(app.types);
    const name = random.pick(names);
    const type = app.types[name];
    const field = random.pick(Object.keys(type.fields));
    switch (random.below(14)) {
      case 0:
        if (field !== type.key) delete type.fields[field];
        return;
      case 1:
      case 2:
      case 3: {
        // Renamed, sometimes to another kind: it keeps its place.
        const to = field === type.key ? random.pick(["id", "code"]) : random.pick(FIELDS);
        if (Object.hasOwn(type.fields, to)) return;
        const same = { ...type.fields[field] };
        // Sometimes the same but for what it points at, or its host.
        if (same.to && random.chance(0.4)) same.to = random.pick(names);
        if (same.for && random.chance(0.4)) same.for = random.pick(HOSTS);
        const spec = field === type.key || random.chance(0.6) ? same : this.field(names);
        type.fields = Object.fromEntries(Object.entries(type.fields).map(([f, was]) => (f === field ? [to, spec] : [f, was])));
        if (field === type.key) type.key = to;
        if (field === type.title) type.title = to;
        for (const other of Object.values(type.fields)) {
          if (other.currency === field) other.currency = to;
          if (other.match === field) other.match = to;
          if (other.when) other.when = Object.fromEntries(Object.entries(other.when).map(([f, wanted]) => [f === field ? to : f, wanted]));
        }
        return;
      }
      case 4:
      case 5:
        return this.addField(type, names);
      case 6:
        if (field !== type.key) type.fields[field] = this.field(names);
        return;
      case 7: {
        const spec = { ...type.fields[field] };
        if (random.chance(0.7)) spec.mine = !spec.mine;
        else if (spec.type === "text") spec.encrypted = true;
        if (field !== type.key) type.fields[field] = spec;
        return;
      }
      case 8: {
        // Renamed, with the refs to it.
        const to = random.pick(TYPES);
        if (Object.hasOwn(app.types, to)) return;
        app.types = Object.fromEntries(Object.entries(app.types).map(([t, was]) => [t === name ? to : t, was]));
        for (const t of Object.values(app.types)) for (const f of Object.values(t.fields)) if (f.to === name) f.to = to;
        return;
      }
      case 9:
        if (random.chance(0.5) && names.length > 1) delete app.types[name];
        else app.types[random.pick(TYPES)] ??= { key: "id", fields: { id: { type: "text", required: true } } };
        return;
      case 10:
        if (type.mine) delete type.mine;
        else type.mine = true;
        return;
      case 11: {
        // What held others is a field of them, or the other way round.
        const [holder, inside] = random.pick([
          ["box", "box.one"],
          ["bag", "bag.one"],
        ] as const);
        const [from, to] = Object.hasOwn(type.fields, holder) ? [holder, inside] : [inside, holder];
        delete type.fields[from];
        for (const f of Object.keys(type.fields)) if (f.startsWith(`${to}.`)) delete type.fields[f];
        type.fields[to] = this.field(names);
        return;
      }
      default: {
        if (!type.stages || random.chance(0.1)) {
          if (type.stages) delete type.stages;
          else type.stages = this.stages();
          return;
        }
        const { states, initial } = type.stages;
        const state = random.pick(states);
        const to = random.pick(STATES);
        const renamed =
          random.chance(0.6) && !states.includes(to) ? states.map((s) => (s === state ? to : s)) : states.filter((s) => s !== state);
        if (renamed.length < 2) return;
        type.stages = this.withMoves(renamed, renamed.includes(initial) ? initial : random.pick(renamed));
      }
    }
  }

  /** Items of a type, as pipelines, the user and older versions may have left them. */
  item(
    appId: string,
    name: string,
    type: TypeSpec,
    key: string,
    id: string,
    tools: { seal: (at: string, text: string) => unknown; file: (field: string, kind: "file" | "image") => Json },
  ): ItemRow {
    const { random } = this;
    const [value, mine]: [Json, Json] = [{}, {}];
    // What no field names: kept as a pipeline sent it, under names a later version may use.
    for (let n = random.chance(0.4) ? 1 + random.below(2) : 0; n > 0; n--)
      this.set(value, random.pick([...FIELDS, "extra", "box.extra"]), this.unique());
    for (const [field, spec] of Object.entries(type.fields)) {
      if (field === type.key) continue;
      const make = () => {
        if (!isFile(spec) && random.chance(0.08)) return random.pick<unknown>(["", null, []]);
        if (spec.encrypted) return tools.seal(`${appId}/${name}/${encodeURIComponent(key)}/${field}`, this.unique());
        if (isFile(spec)) return tools.file(field, spec.type as "file" | "image");
        return random.chance(0.12)
          ? random.pick<unknown>([
              this.unique(),
              7000 + this.made++,
              true,
              { one: this.unique(), two: this.unique(), in: { deep: this.unique() } },
              "x".repeat(1500),
            ])
          : this.valueOf(spec);
      };
      if (random.chance(spec.mine ? 0.15 : 0.6)) this.set(value, field, make());
      if (random.chance(spec.mine ? 0.6 : 0.1)) mine[field] = make();
    }
    value[type.key] = key;
    const states = type.stages?.states ?? [];
    const stageDates = Object.fromEntries(
      states.filter(() => random.chance(0.4)).map((s) => [s, new Date(Date.UTC(2020, 0, 1 + random.below(2000))).toISOString()]),
    );
    return {
      dataEntityId: id,
      type: name,
      key,
      value,
      mine,
      stage: states.length > 0 && random.chance(0.7) ? random.pick(states) : null,
      stageDates,
    };
  }

  private valueOf(spec: FieldSpec): unknown {
    const { random } = this;
    switch (spec.type) {
      case "number":
      case "money":
        return 7000 + this.made++;
      case "datetime":
        return new Date(Date.UTC(2020, 0, 1 + random.below(2000), random.below(24))).toISOString();
      case "credential":
        return `00000000-0000-4000-8000-${String(++this.made).padStart(12, "0")}`;
      case "date":
        return `20${10 + random.below(20)}-0${1 + random.below(9)}-1${random.below(10)}`;
      case "yesno":
        return random.chance(0.5);
      case "enum":
        return random.pick(spec.values!);
      case "email":
        return `${this.unique()}@example.com`;
      case "url":
        return `https://example.com/${this.unique()}`;
      case "list":
        return spec.of === undefined && random.chance(0.5) ? [{ part: this.unique() }, 7000 + this.made++] : [this.unique(), this.unique()];
      default:
        return random.chance(0.2) ? random.pick(["12", "2024-02-03", "low", "yes", "0"]) : this.unique();
    }
  }

  private unique(): string {
    return `v${++this.made}`;
  }

  private set(value: Json, path: string, next: unknown): void {
    const names = path.split(".");
    const last = names.pop()!;
    let at = value;
    for (const name of names) {
      if (typeof at[name] !== "object" || at[name] === null || Array.isArray(at[name])) at[name] = {};
      at = at[name] as Json;
    }
    at[last] = next;
  }
}

export function isFile(spec: FieldSpec): boolean {
  return spec.type === "file" || spec.type === "image";
}
