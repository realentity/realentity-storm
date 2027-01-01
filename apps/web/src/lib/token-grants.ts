import { type AccessGrantChoiceView, type AccessGrantRequest } from "@realentity/storm-shared";

/** A type's rights, as the new-token page ticks them. */
export type Rights = { read: boolean; write: boolean; changeMine: boolean };
export type Right = keyof Rights;
export const RIGHTS: readonly Right[] = ["read", "write", "changeMine"];
export const NONE: Rights = { read: false, write: false, changeMine: false };

/** A token's grants as the page holds them: per App, each type's rights, and run. No grant covers a type it doesn't name. */
export type GrantDraft = Record<string, { types: Record<string, Rights>; run: boolean }>;

const hasAny = (rights: Rights) => rights.read || rights.write || rights.changeMine;

/** One right ticked or not; change my fields needs write: one goes with the other. */
export function withRight(rights: Rights, right: Right, on: boolean): Rights {
  return { ...rights, [right]: on, ...(right === "changeMine" && on ? { write: true } : {}), ...(right === "write" && !on ? { changeMine: false } : {}) };
}

/** The draft with one right on one type, or (`typeId` null) on each of the App's types there are now. */
export function setRight(draft: GrantDraft, choice: AccessGrantChoiceView, typeId: string | null, right: Right, on: boolean): GrantDraft {
  const app = draft[choice.appId] ?? { types: {}, run: false };
  const ids = typeId === null ? choice.types.map((type) => type.typeId) : [typeId];
  const types = { ...app.types };
  for (const id of ids) types[id] = withRight(types[id] ?? NONE, right, on);
  return { ...draft, [choice.appId]: { ...app, types } };
}

export function setRun(draft: GrantDraft, appId: string, on: boolean): GrantDraft {
  return { ...draft, [appId]: { ...(draft[appId] ?? { types: {} }), run: on } };
}

/** The All row's box for a right: on when every type has it, mixed when some do. */
export function allState(draft: GrantDraft, choice: AccessGrantChoiceView, right: Right): "on" | "off" | "mixed" {
  const app = draft[choice.appId];
  const on = choice.types.filter((type) => app?.types[type.typeId]?.[right]).length;
  return on === 0 ? "off" : on === choice.types.length ? "on" : "mixed";
}

/** What the page sends: a grant per type with a right, and the App's own one (typeId null) only for run. */
export function draftGrants(draft: GrantDraft): AccessGrantRequest[] {
  return Object.entries(draft).flatMap(([appId, app]) => [
    ...(app.run ? [{ appId, typeId: null, read: false, write: false, changeMine: false, run: true }] : []),
    ...Object.entries(app.types)
      .filter(([, rights]) => hasAny(rights))
      .map(([typeId, rights]) => ({ appId, typeId, ...rights, run: false })),
  ]);
}

/** Whether the letters of `query` come in `text` in order (case and spaces aside): "mms" finds Memos. */
export function fuzzyMatch(query: string, text: string): boolean {
  const wanted = query.toLowerCase().replace(/\s+/g, "");
  const within = text.toLowerCase();
  let at = 0;
  for (const letter of wanted) {
    at = within.indexOf(letter, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

/** The Apps the search finds, by their name or one of their types' titles; all of them for an empty search. */
export function findApps(choices: readonly AccessGrantChoiceView[], query: string): AccessGrantChoiceView[] {
  if (query.trim() === "") return [...choices];
  return choices.filter((choice) => fuzzyMatch(query, choice.name) || choice.types.some((type) => fuzzyMatch(query, type.title)));
}

const RIGHT_WORDS: Record<Right, string> = { read: "read", write: "write", changeMine: "change my fields" };

/** What the token will do, one line per App: "Memos: Memo: read, write · run its pipelines". Types with the same rights together. */
export function draftSummary(draft: GrantDraft, choices: readonly AccessGrantChoiceView[]): string[] {
  return choices.flatMap((choice) => {
    const app = draft[choice.appId];
    if (!app) return [];
    const byRights = new Map<string, string[]>();
    for (const type of choice.types) {
      const rights = app.types[type.typeId] ?? NONE;
      if (!hasAny(rights)) continue;
      const words = RIGHTS.filter((right) => rights[right]).map((right) => RIGHT_WORDS[right]).join(", ");
      byRights.set(words, [...(byRights.get(words) ?? []), type.title]);
    }
    const parts = [...byRights].map(([words, titles]) => `${titles.length === choice.types.length && titles.length > 1 ? "every type" : titles.join(", ")}: ${words}`);
    if (app.run) parts.push("run its pipelines");
    return parts.length === 0 ? [] : [`${choice.name}: ${parts.join(" · ")}`];
  });
}

/** M82: what the Design right does, as the summary and the token's list say it. */
export const DESIGN_LINE = "Design Apps: read Storm's steps, formats and examples, and check App files";

/** Why the token can't be created yet, the first thing missing; null when it can. */
export function notReady(input: { name: string; taken: boolean; grants: number; code: boolean }): string | null {
  if (input.name.trim() === "") return "Give it a name.";
  if (input.taken) return "You have a token with this name.";
  if (input.grants === 0) return "Tick at least one right, or Design Apps.";
  if (!input.code) return "Enter the 6-digit code from your authenticator app.";
  return null;
}
