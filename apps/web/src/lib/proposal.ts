/** M72-T10 (references by id): the saved App or pipeline a proposal's part changes, as its card says it. */
export interface PartChange {
  id: string;
  /** Its name now. */
  nameNow: string;
  /** The proposal gives it another name. */
  renamed: boolean;
}

/** What a part changes, by id (null: it is new); `name` is what the proposal calls it. */
export function changeOf(id: string | null, nameNow: string | null, name: string): PartChange | null {
  if (!id || !nameNow) return null;
  return { id, nameNow, renamed: nameNow !== name };
}
