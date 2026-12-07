import { ENTITY_FIELD, keyAcronym, titleFromAcronym } from "@realentity/storm-shared";

/** M74-T4b2: a new type, field or state as named in a designer: its acronym (its key), and its own title if any. */
export type NewPart = { key: string; title: string | undefined } | { problem: string };

/**
 * M74-T4b2: what a name typed for a new type, field or state makes: one that is already a key (`due_date`,
 * `company.name`) is taken as it is; otherwise its acronym (`Job offer` → `job_offer`, `issuerKey` → `issuer_key`).
 * What was typed is kept as its title when it is words (not a key written another way, as `issuerKey` or `To-do`)
 * that the title made from the acronym says otherwise (`Offers (2026)`, `Дата`). Refused when it makes no acronym or
 * one `taken` has.
 */
export function newPart(typed: string, taken: readonly string[]): NewPart {
  const name = typed.trim();
  if (!name) return { problem: "" };
  const key = ENTITY_FIELD.test(name) ? name : keyAcronym(name);
  if (!key) return { problem: "Use letters or digits" };
  if (taken.includes(key)) return { problem: `${key} is taken` };
  const words = !/^[A-Za-z0-9_.-]+$/.test(name);
  return { key, title: words && name !== titleFromAcronym(key) ? name : undefined };
}
