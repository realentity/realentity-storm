/**
 * M74-T1 (everything by id): every Storm resource has an Id (a UUID: every reference inside Storm), an Acronym (the
 * text's key: unique in its scope, never changed) and a Title (what people read: a rename). Storm asks for one of its
 * resources with a StormSignature (exactly one: by id, or by acronym in its scope) or a StormLookup (a signature, or a
 * title in its scope that exactly one answers); never by anything else.
 */

/** The kinds of resource, and the scope each one's acronym is unique in. */
export interface StormScopes {
  app: { userId: string };
  /** One of an App's (unique in it), or one of no App (unique among the user's of no App). */
  pipeline: { appId: string } | { userId: string; appId: null };
  type: { appId: string };
  field: { typeId: string };
  stage: { typeId: string };
  topic: { userId: string };
  recipe: { userId: string };
  document: { userId: string };
  credential: { userId: string };
  collection: { userId: string };
}

export type StormKind = keyof StormScopes;

export const STORM_KINDS: readonly StormKind[] = ["app", "pipeline", "type", "field", "stage", "topic", "recipe", "document", "credential", "collection"];

/** Exactly one resource: by its id, or by its acronym in its scope. A unique pointer: writes go by it only. */
export type StormSignature<K extends StormKind = StormKind> = { kind: K; id: string } | { kind: K; acronym: string; scope: StormScopes[K] };

/** A signature, or a title in its scope: found only when exactly one resource answers. */
export type StormLookup<K extends StormKind = StormKind> = StormSignature<K> | { kind: K; title: string; scope: StormScopes[K] };

/** What a resolver knows of each candidate. */
export interface StormIdentity {
  id: string;
  acronym: string;
  title: string;
}

/** An acronym: lowercase a-z and 0-9 in words joined by one `_`, starting with a letter, at most 64 characters. */
export const ACRONYM = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const ACRONYM_MAX = 64;

/** Why `text` isn't an acronym; null: it is one. */
export function acronymProblem(text: string): string | null {
  if (text.length === 0) return "an acronym can't be empty";
  if (text.length > ACRONYM_MAX) return `an acronym has at most ${ACRONYM_MAX} characters`;
  if (!/^[a-z]/.test(text)) return "an acronym starts with a lowercase letter (a-z)";
  if (!ACRONYM.test(text)) return "an acronym is lowercase a-z and 0-9, in words joined by one _ (snake_case)";
  return null;
}

export function isAcronym(text: string): boolean {
  return acronymProblem(text) === null;
}

/** Cyrillic in Latin letters: Bulgaria's official system (2009), and the letters other languages add. */
const CYRILLIC: Readonly<Record<string, string>> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n",
  о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sht", ъ: "a", ь: "y",
  ю: "yu", я: "ya", ё: "yo", ы: "y", э: "e", і: "i", ї: "yi", є: "ye", ґ: "g", ў: "u", ј: "j", љ: "lj", њ: "nj",
  ђ: "dj", ћ: "c", џ: "dz", ѓ: "gj", ќ: "kj", ѕ: "dz",
};

/** A lowercase text's Cyrillic in Latin letters; "ия" at the end of a word is "ia", as the Bulgarian system has it. */
export function transliterate(text: string): string {
  return text.replace(/ия(?![\p{L}\p{N}])/gu, "ia").replace(/[\u0400-\u04ff]/g, (letter) => CYRILLIC[letter] ?? "");
}

/**
 * The acronym proposed for a title: its letters and digits in lowercase (Cyrillic transliterated, accents dropped), the
 * rest a single `_`; one that starts with a digit gets an `x_` before it. Null when the title has no letter or digit to
 * make one of.
 */
export function acronymFromTitle(title: string): string | null {
  // Composed first: a decomposed й is still й, not и with a breve.
  const words = transliterate(title.normalize("NFC").toLowerCase())
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  let acronym = words.join("_");
  if (!/^[a-z]/.test(acronym)) acronym = `x_${acronym}`;
  return trimToMax(acronym);
}

/**
 * M74-T4b2: the acronym a key of outside data is read as ("dueDate", "DueDate" and "due-date" are "due_date"; "URLPath"
 * is "url_path"); null when it has no letter or digit.
 */
export function keyAcronym(key: string): string | null {
  return acronymFromTitle(key.replace(/([A-Z])(?=[A-Z][a-z])/g, "$1 ").replace(/([a-z0-9])([A-Z])/g, "$1 $2"));
}

/**
 * M74-T4b1: the title a part without one of its own shows, made from its acronym: its words, the first capitalised
 * ("due_date" and "dueDate" are "Due date").
 */
export function titleFromAcronym(acronym: string): string {
  const words = acronym
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** `wanted`, or the first of `wanted_2`, `wanted_3`… that `taken` doesn't have (for a second install of an App). */
export function freeAcronym(wanted: string, taken: ReadonlySet<string>): string {
  if (!taken.has(wanted)) return wanted;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const candidate = `${trimToMax(wanted, ACRONYM_MAX - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function trimToMax(acronym: string, max = ACRONYM_MAX): string {
  return acronym.length <= max ? acronym : acronym.slice(0, max).replace(/_+$/, "");
}

/** A path names a part from outside its scope: `reading_list/book_feed`, `reading_list/book/author`. */
export const PATH_SEPARATOR = "/";

/** The acronyms of a path, or why it isn't one. */
export function readPath(path: string): { ok: true; acronyms: string[] } | { ok: false; problem: string } {
  const acronyms = path.split(PATH_SEPARATOR);
  for (const acronym of acronyms) {
    const problem = acronymProblem(acronym);
    if (problem) return { ok: false, problem: `"${path}": ${problem}` };
  }
  return { ok: true, acronyms };
}

export function pathOf(...acronyms: string[]): string {
  return acronyms.join(PATH_SEPARATOR);
}

/** What the lookup asked for, as people read it: in errors and logs, never a title's guess. */
export function describeLookup(lookup: StormLookup): string {
  if ("id" in lookup) return `${lookup.kind} ${lookup.id}`;
  if ("acronym" in lookup) return `${lookup.kind} "${lookup.acronym}"`;
  return `${lookup.kind} titled "${lookup.title}"`;
}

export function isSignature(lookup: StormLookup): lookup is StormSignature {
  return "id" in lookup || "acronym" in lookup;
}

/** Why a lookup found none or more than one: never a pick among several. */
export class StormLookupError extends Error {
  /** The ones it found, by acronym: the same answer whatever order they were read in (M74). */
  readonly candidates: readonly StormIdentity[];

  constructor(
    readonly lookup: StormLookup,
    readonly found: "none" | "several",
    candidates: readonly StormIdentity[] = [],
  ) {
    const sorted = [...candidates].sort((a, b) => a.acronym.localeCompare(b.acronym));
    super(
      found === "none"
        ? `No ${describeLookup(lookup)}`
        : `More than one ${describeLookup(lookup)}: ${sorted.map((c) => `"${c.acronym}"`).join(", ")}`,
    );
    this.name = "StormLookupError";
    this.candidates = sorted;
  }
}

/** Titles are compared as people read them: case, accents and spacing don't tell two apart. */
export function sameTitle(a: string, b: string): boolean {
  const plain = (text: string) =>
    text
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  return plain(a) === plain(b);
}

/**
 * The one resource a lookup names among `candidates` (all of its scope, as its resolver read them): by id, by acronym,
 * or by title when exactly one has it. None or several throw; a title never picks one of several.
 */
export function resolveIn<T extends StormIdentity>(lookup: StormLookup, candidates: readonly T[]): T {
  const matches = candidates.filter((c) => {
    if ("id" in lookup) return c.id === lookup.id;
    if ("acronym" in lookup) return c.acronym === lookup.acronym;
    return sameTitle(c.title, lookup.title);
  });
  if (matches.length === 1) return matches[0];
  throw new StormLookupError(lookup, matches.length === 0 ? "none" : "several", matches);
}

/** Why `acronym` can't be added among `taken` (its scope's acronyms); null: it can. */
export function acronymTakenProblem(acronym: string, taken: ReadonlySet<string>): string | null {
  return acronymProblem(acronym) ?? (taken.has(acronym) ? `"${acronym}" is taken here: an acronym is unique in its scope` : null);
}
