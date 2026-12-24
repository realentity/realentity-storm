import { z } from "zod";

/**
 * M73-T6: the model the steps call in the browser stack (the worker's STEP_LLM): nothing goes to Claude. Each answer is
 * worked out from what it is asked, so a test's data decides it:
 * - llm.generate: the item's title and its notes (its link and hashtags when the instruction asks for "the link" and
 *   hashtags);
 * - llm.summarize: the titles of what it is given, one a line (a release's, an item's), else its first words;
 * - llm.extract: each field from a `name: value` in the content (a PDF's text too), or the content's key of that name;
 *   "" otherwise;
 * - llm.classify: the first of the labels the item names, else "other" (or "skip", "none"), else the first label;
 * - llm.score: "score NN" in the item, else 50;
 * - email.classify: as llm.classify, each email an item; email.draftReply: a short reply naming the email's subject;
 * - anything else: a made-up value of the schema's shape.
 */
export const TEST_STEP_LLM = {
  structured(request: {
    choice: { model: string };
    system?: string;
    prompt: string;
    schema: z.ZodObject;
    files?: { mime: string; data: Buffer }[];
  }) {
    // The instruction and the labels may be in the system prompt (email.classify's, cached); a PDF's text is content too.
    const files = (request.files ?? []).map((f) => (f.mime === "application/pdf" ? pdfText(f.data) : "")).join("\n");
    const output = answer(`${request.system ?? ""}\n${request.prompt}`, request.schema, files);
    const usage = {
      models: [request.choice.model],
      calls: 1,
      inputTokens: Math.ceil(request.prompt.length / 4),
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.0005,
    };
    return Promise.resolve({ output: request.schema.parse(output), usage });
  },
};

function answer(prompt: string, schema: z.ZodObject, files: string): unknown {
  const shape = schema.shape as Record<string, z.ZodType>;
  // A tag's block, the innermost one (the system prompt may name a tag before the prompt's block of it).
  const between = (tag: string) => new RegExp(`<${tag}>\\n?((?:(?!<${tag}>)[\\s\\S])*?)\\n?</${tag}>`).exec(prompt)?.[1] ?? "";
  if ("text" in shape && Object.keys(shape).length === 1) return { text: generated(between("instruction"), between("context")) };
  if ("summary" in shape) return { summary: summary(between("content")) };
  if ("body" in shape && "language" in shape) return { body: reply(prompt), language: "en" };
  if ("values" in shape) {
    const names = [...between("task").matchAll(/^- (\w+): /gm)].map((m) => m[1]);
    const content = [between("content"), files].filter(Boolean).join("\n");
    return { values: names.map((name) => ({ name, value: found(content, name) })) };
  }
  if ("results" in shape) {
    const items = itemsOf(prompt);
    const labels = between("labels")
      .split(",")
      .map((l) => l.trim())
      .filter(Boolean);
    // An item naming none of the labels: "other" (or "skip", "none") where there is one, else the first.
    const fallback = labels.find((l) => ["other", "skip", "none"].includes(l.toLowerCase())) ?? labels[0];
    return {
      results: items.map(({ index, text }) => {
        if (labels.length > 0)
          return { index, label: labels.find((l) => text.toLowerCase().includes(l.toLowerCase())) ?? fallback, reason: "Scripted." };
        const score = /\bscore\D{0,3}(\d{1,3})\b/i.exec(text)?.[1];
        return { index, score: score ? Number(score) : 50, reason: score ? "As it says." : "Nothing stands out." };
      }),
    };
  }
  return sample(z.toJSONSchema(schema) as JsonSchema);
}

/** The items of a per-item prompt: one JSON line each, with its index, or an <email index="N"> block each. */
function itemsOf(prompt: string): { index: number; text: string }[] {
  // An email's subject and text: not its headers (the account's address is no label).
  const emails = [...prompt.matchAll(/<email index="(\d+)"[^>]*>([\s\S]*?)<\/email>/g)].map((m) => ({
    index: Number(m[1]),
    text: m[2].replace(/^(From|To|Cc|Date|Attachments): .*$/gm, ""),
  }));
  if (emails.length > 0) return emails;
  return prompt
    .split("\n")
    .map((line) => ({ line, index: /"index":\s*(\d+)/.exec(line)?.[1] }))
    .filter((l): l is { line: string; index: string } => l.index !== undefined)
    .map(({ line, index }) => ({ index: Number(index), text: line }));
}

function generated(instruction: string, context: string): string {
  const item = parsed(context);
  if (!item) return words(context || instruction, 20);
  const field = (key: string) => (typeof item[key] === "string" && item[key] ? String(item[key]) : "");
  const parts = [`${field("title") || field("name") || "It"}: ${field("notes") || field("summary") || field("about")}`.trim()];
  if (/\bthe link\b/i.test(instruction) && field("url")) parts.push(field("url"));
  if (/hashtag/i.test(instruction) && field("hashtags")) parts.push(field("hashtags"));
  return parts.join(" ");
}

/** A reply to the prompt's last email, naming its subject. */
function reply(prompt: string): string {
  const subject = [...prompt.matchAll(/^Subject: (.*)$/gm)].at(-1)?.[1] ?? "your email";
  return `Hello,\n\nThank you for your email about "${subject}". I'll come back to you on [date].\n\nBest regards`;
}

/** A field's value in the content: its key in the content's JSON, or a `name: value` line (an email's text, in JSON, too). */
function found(content: string, name: string): string {
  const json = parsed(content);
  const value = json?.[name];
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  const line = new RegExp(`(?:^|[\\s,{"]|\\\\n)${name}"?\\s*[:=]\\s*"?([^"\\n\\\\,;}]+)`, "i").exec(content)?.[1];
  return line?.trim() ?? "";
}

/** The text a PDF shows: its strings drawn with Tj (src/test-pdf.ts' PDFs). */
function pdfText(data: Buffer): string {
  return [...data.toString("latin1").matchAll(/\((.*?)\) Tj/g)].map((m) => m[1]).join("\n");
}

function parsed(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function summary(content: string): string {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return words(content, 12);
  }
  const titles = (Array.isArray(value) ? value : [value])
    .map((v) => (v as { title?: unknown } | null)?.title)
    .filter((t): t is string => typeof t === "string");
  return titles.length ? titles.join("\n") : words(content, 12);
}

function words(text: string, n: number): string {
  return text.replace(/\s+/g, " ").trim().split(" ").slice(0, n).join(" ") || "Nothing to say.";
}

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  minimum?: number;
};

function sample(schema: JsonSchema): unknown {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, sample(v)]));
  if (type === "array") return [];
  if (type === "number" || type === "integer") return schema.minimum ?? 0;
  if (type === "boolean") return false;
  return "example";
}
