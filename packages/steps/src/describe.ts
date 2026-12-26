import { z } from "zod";
import { EmailMessageSchema, type StepCatalog, type StepDefinition } from "./catalog";

/** Schemas used by several steps: described once, referred to by name. */
const NAMED: [string, z.ZodType][] = [["EmailMessage", EmailMessageSchema]];

interface Def {
  type: string;
  innerType?: z.ZodType;
  element?: z.ZodType;
  valueType?: z.ZodType;
  defaultValue?: unknown;
}

export const defOf = (schema: z.ZodType): Def => (schema as unknown as { def: Def }).def;

/**
 * The step catalog as text for the builder's system prompt (docs/design.md §2.3: the builder can only use these): each
 * step's purpose, flags, parameters and output fields, compact enough to cache.
 */
export function describeCatalog(catalog: StepCatalog): string {
  const named = NAMED.map(([name, schema]) => `${name}:\n${fields(schema as z.ZodObject, "  ")}`).join("\n");
  return [...catalog.list().map(describeStep), `Shared types:\n${named}`].join("\n\n");
}

/**
 * The step index for the builder's system prompt (M72-T1): one line per step, what it is for and its parameters' names,
 * so the model knows every step there is without reading each one whole; `describeSteps` gives the ones it uses.
 */
export function describeIndex(catalog: StepCatalog): string {
  return catalog
    .list()
    .map((step) => {
      const shape = step.input.shape as Record<string, z.ZodType>;
      const params = Object.entries(shape).map(([key, schema]) => `${key}${unwrap(schema).optional ? "?" : ""}`);
      const flag = step.sideEffect ? " [side effect]" : "";
      return `- ${step.type}${flag}: ${firstClause(step.description)}${params.length ? ` (${params.join(", ")})` : ""}`;
    })
    .join("\n");
}

/**
 * The steps named, each whole (what `describeCatalog` gives for every step), with the shared types they use; `unknown`:
 * the types the catalog doesn't have.
 */
export function describeSteps(catalog: StepCatalog, types: string[]): { text: string; unknown: string[] } {
  const steps = [...new Set(types)].map((type) => catalog.get(type) ?? type);
  const unknown = steps.filter((s): s is string => typeof s === "string");
  const found = steps.filter((s): s is StepDefinition => typeof s !== "string").map(describeStep);
  const used = NAMED.filter(([name]) => found.some((text) => new RegExp(`\\b${name}\\b`).test(text)));
  const shared = used.map(([name, schema]) => `${name}:\n${fields(schema as z.ZodObject, "  ")}`);
  return { text: [...found, ...(shared.length ? [`Shared types:\n${shared.join("\n")}`] : [])].join("\n\n"), unknown };
}

/** A description's first clause: up to its first ". ", ": " or "; " outside brackets and code, at most 200 characters. */
function firstClause(text: string): string {
  let depth = 0;
  let code = false;
  let end = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "`") code = !code;
    else if (!code && "({[".includes(c)) depth++;
    else if (!code && ")}]".includes(c)) {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && i < CLAUSE) end = i + 1;
    } else if (!code && depth === 0 && ".:;".includes(c) && (text[i + 1] === " " || i === text.length - 1)) return clip(text.slice(0, i), end);
    else if (!code && depth === 0 && c === "," && i < CLAUSE) end = i;
  }
  return clip(text, end);
}

const CLAUSE = 200;

/**
 * A clause longer than 200 characters ends where it last could before them outside brackets (`end`: after a closing
 * one, or at a comma), else at its last word: never inside a word.
 */
function clip(text: string, end: number): string {
  if (text.length <= CLAUSE) return text;
  return `${text.slice(0, end > 0 ? end : text.lastIndexOf(" ", CLAUSE - 1)).trimEnd()}…`;
}

export function describeStep(step: StepDefinition): string {
  const flags = [
    step.sideEffect && "SIDE EFFECT (runs only after the user presses Act at its gate)",
    step.targets &&
      `targets: ${Object.entries(step.targets)
        .map(([field, kind]) => `${field} (${kind})`)
        .join(", ")}`,
    step.llmOutput && "output written by an LLM",
    step.acceptsCredentials && `accepts {{cred:name}}${Array.isArray(step.acceptsCredentials) ? ` in ${step.acceptsCredentials.join(", ")}` : ""}`,
    step.headed && "headed browser",
  ].filter(Boolean);
  return [
    `## ${step.type}`,
    step.description,
    ...(flags.length ? [`Flags: ${flags.join("; ")}`] : []),
    "with:",
    fields(step.input, "  ") || "  (none)",
    "output:",
    fields(step.output, "  ") || "  (none)",
  ].join("\n");
}

function fields(object: z.ZodObject, indent: string): string {
  return Object.entries(object.shape as Record<string, z.ZodType>)
    .map(([key, schema]) => {
      const { type, optional, fallback } = unwrap(schema);
      const rendered = render(type, indent);
      const description = schema.description ?? type.description;
      // "list of objects", "list of emails": type labels for the UI, the rendered type already says it.
      const note = description && !description.startsWith("list of") ? `  # ${description}` : "";
      return `${indent}${key}${optional ? "?" : ""}: ${rendered}${fallback}${note}`;
    })
    .join("\n");
}

/** Strips optional/default/nullable wrappers, noting what they mean for the author. */
export function unwrap(schema: z.ZodType): { type: z.ZodType; optional: boolean; fallback: string } {
  let type = schema;
  let optional = false;
  let fallback = "";
  for (;;) {
    const def = defOf(type);
    if (def.type === "optional" && def.innerType) optional = true;
    else if (def.type === "default" && def.innerType) {
      optional = true;
      const value = typeof def.defaultValue === "function" ? (def.defaultValue as () => unknown)() : def.defaultValue;
      fallback = ` = ${JSON.stringify(value)}`;
    } else if (def.type === "nullable" && def.innerType) fallback += " (or null)";
    else return { type, optional, fallback };
    type = def.innerType;
  }
}

function render(schema: z.ZodType, indent: string): string {
  const name = NAMED.find(([, named]) => named === schema)?.[0];
  if (name) return name;
  const def = defOf(schema);
  switch (def.type) {
    case "optional":
    case "default":
    case "nullable":
      return render(unwrap(schema).type, indent);
    case "array":
      return `list of ${def.element ? render(def.element, indent) : "unknown"}`;
    case "object":
      return `{\n${fields(schema as z.ZodObject, `${indent}  `)}\n${indent}}`;
    case "record":
      return "object";
    case "unknown":
    case "any":
      return "any";
    default:
      return leaf(schema);
  }
}

/** A primitive with its bounds, from its JSON Schema. */
export function leaf(schema: z.ZodType): string {
  let json: Record<string, unknown>;
  try {
    json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
  } catch {
    return "any";
  }
  if (Array.isArray(json.enum)) return json.enum.map((v) => JSON.stringify(v)).join(" | ");
  if ("const" in json) return JSON.stringify(json.const);
  const type = json.type === "integer" ? "integer" : typeof json.type === "string" ? json.type : "any";
  const bounds = [
    range(json.minimum, json.maximum),
    range(json.minLength, json.maxLength, " chars"),
    typeof json.format === "string" ? json.format : null,
  ].filter(Boolean);
  return bounds.length ? `${type} (${bounds.join(", ")})` : type;
}

function range(min: unknown, max: unknown, unit = ""): string | null {
  // z.int() carries the safe-integer bounds: no real limit.
  if (min === Number.MIN_SAFE_INTEGER) min = undefined;
  if (max === Number.MAX_SAFE_INTEGER) max = undefined;
  if (typeof min === "number" && typeof max === "number") return `${min}–${max}${unit}`;
  if (typeof min === "number") return `≥ ${min}${unit}`;
  if (typeof max === "number") return `≤ ${max}${unit}`;
  return null;
}
