import type { z } from "zod";
import { defOf, leaf, unwrap } from "./describe";
import { RETIRED } from "@realentity/storm-shared";

interface FormatDef {
  type: string;
  shape?: Record<string, z.ZodType>;
  options?: z.ZodType[];
  values?: unknown[];
  in?: z.ZodType;
  out?: z.ZodType;
  keyType?: z.ZodType;
  valueType?: z.ZodType;
  element?: z.ZodType;
  getter?: () => z.ZodType;
}

const def = (schema: z.ZodType) => defOf(schema) as unknown as FormatDef;

/**
 * M72-T1: a format (the App definition, a pipeline's trigger, its needs) as text for the builder's prompt, from its zod
 * schema: every key with its type, bounds and default, `?` when it may be left out, and its `.describe()` as a note. So
 * a change of the schema reaches the prompt, which can't go stale. Alternatives are listed one per line.
 */
export function describeFormat(schema: z.ZodType, named: Record<string, z.ZodType> = {}): string {
  names = new Map(Object.entries(named).map(([name, s]) => [s, name]));
  try {
    return render(schema, "");
  } finally {
    names = new Map();
  }
}

/** Schemas described elsewhere in the same prompt, written by their name (Needs, Trigger). */
let names = new Map<z.ZodType, string>();

function render(schema: z.ZodType, indent: string): string {
  const name = names.get(schema);
  if (name) return name;
  const d = def(schema);
  switch (d.type) {
    case "optional":
    case "default":
    case "nullable":
    case "prefault":
    case "readonly":
    case "catch":
      return render(unwrap(schema).type, indent);
    case "pipe": {
      // M74-T2c1: a preprocess (`name:` read as `title:`) is a transform into the schema: that is what is written.
      const written = d.in && def(d.in).type !== "transform" ? d.in : d.out;
      return written ? render(written, indent) : "any";
    }
    case "lazy":
      return d.getter ? render(d.getter(), indent) : "any";
    case "object":
      return object(d.shape ?? {}, indent);
    case "array":
      return `list of ${d.element ? render(d.element, indent) : "any"}`;
    case "record":
      return `{ ${d.keyType ? key(d.keyType) : "<name>"}: ${d.valueType ? render(d.valueType, `${indent}  `) : "any"} }`;
    case "literal":
      return (d.values ?? []).map((v) => JSON.stringify(v)).join(" | ");
    case "union":
      return union(d.options ?? [], indent);
    case "unknown":
    case "any":
      return "any";
    default:
      return leaf(schema);
  }
}

function object(shape: Record<string, z.ZodType>, indent: string): string {
  const inner = `${indent}  `;
  // M76: a key that is no longer written (refused with what to write instead) isn't part of the format.
  const lines = Object.entries(shape).flatMap(([name, schema]) => {
    const { type, optional, fallback } = unwrap(schema);
    if ((schema.description ?? type.description) === RETIRED) return [];
    return [`${inner}${name}${optional ? "?" : ""}: ${noted(`${render(type, inner)}${fallback}`, schema.description ?? type.description)}`];
  });
  return lines.length ? `{\n${lines.join("\n")}\n${indent}}` : "{}";
}

/** A note at the end of a value's first line: after a block's opening, where it is seen before the block's keys. */
function noted(text: string, note: string | undefined): string {
  if (!note) return text;
  const end = text.indexOf("\n");
  return end < 0 ? `${text}  # ${note}` : `${text.slice(0, end)}  # ${note}${text.slice(end)}`;
}

/** Plain alternatives on one line ("manual" | text); alternatives with keys each on a line of their own. */
function union(options: z.ZodType[], indent: string): string {
  const rendered = flat(options).map((option) => ({ text: render(option, `${indent}    `), note: option.description }));
  if (rendered.every((r) => !r.text.includes("\n") && !r.note)) return rendered.map((r) => r.text).join(" | ");
  return `one of:\n${rendered.map((r) => `${indent}  - ${noted(r.text, r.note)}`).join("\n")}`;
}

/** A union's options, with a union among them spliced in (a trigger is manual, a schedule, an event or a webhook). */
function flat(options: z.ZodType[]): z.ZodType[] {
  return options.flatMap((option) => {
    const d = def(option);
    return d.type === "union" && !option.description ? flat(d.options ?? []) : [option];
  });
}

/** A record's key: its description, or what it is ("<name>"). */
function key(schema: z.ZodType): string {
  return schema.description ? `<${schema.description}>` : "<name>";
}
