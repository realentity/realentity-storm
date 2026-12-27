import { type DataFieldView } from "@realentity/storm-shared";

/** M68-T2: what a field is, said shortly: its kind, a list's kind, a ref's type. */
export function fieldKind(field: DataFieldView): string {
  if (field.kind === "list") return field.of === "ref" ? `list of ${field.to ?? "ref"}` : "list of text";
  if (field.kind === "ref") return `ref to ${field.to ?? "?"}`;
  return field.kind;
}

/** Its marks: required, mine (set by me on a form), encrypted. */
export function fieldMarks(field: DataFieldView): string[] {
  return [field.required && "required", field.mine && "mine", field.encrypted && "encrypted"].filter((m): m is string => !!m);
}
