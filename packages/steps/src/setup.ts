import { type CompiledDefinition, type CompiledStep, type ExampleNeed } from "@realentity/storm-shared";
import { defaultCatalog, type StepCatalog } from "./catalog";

type Need = Omit<ExampleNeed, "label">;

const SAID: Record<"email" | "google-calendar" | "telegram" | "llm", string> = {
  email: "An email account",
  "google-calendar": "Google Calendar",
  telegram: "Telegram",
  llm: "The LLM",
};

/**
 * M67-T7: what an App's pipelines need set up before they can run, from what their steps say (the catalog's `setup`,
 * its LLM steps), the recipes they read and a Telegram command that starts one: the checklist of an App that doesn't
 * say it itself (one made in the chat or by hand). Each says which pipelines need it.
 */
export function setupOf(pipelines: CompiledDefinition[], catalog: StepCatalog = defaultCatalog()): ExampleNeed[] {
  const needs = new Map<string, { need: Need; by: string[] }>();
  for (const p of pipelines) {
    const started = typeof p.trigger === "object" && "on" in p.trigger && p.trigger.on === "telegram.command";
    for (const need of [...(started ? [{ kind: "telegram" } as const] : []), ...p.steps.flatMap((s) => stepNeeds(s, catalog))]) {
      const key = need.kind === "recipe" ? `recipe:${need.name}` : need.kind;
      const entry = needs.get(key) ?? { need, by: [] as string[] };
      if (!entry.by.includes(p.title)) entry.by.push(p.title);
      needs.set(key, entry);
    }
  }
  return [...needs.values()].map(({ need, by }) => ({ ...need, label: `${said(need)}, for ${forWhich(by)}` }));
}

function stepNeeds(step: CompiledStep, catalog: StepCatalog): Need[] {
  const definition = catalog.get(step.type);
  const needs: Need[] = [];
  if (definition?.setup) needs.push({ kind: definition.setup });
  if (definition?.llm) needs.push({ kind: "llm" });
  if (step.type === "browser.extract") {
    const recipes = (step.with as { recipes?: unknown }).recipes;
    // One named in the pipeline; a reference is a setting's, asked for as a slot.
    for (const name of Array.isArray(recipes) ? recipes : []) if (typeof name === "string" && !name.includes("{{")) needs.push({ kind: "recipe", name });
  }
  return needs;
}

function said(need: Need): string {
  return need.kind === "recipe" ? `The recipe ${need.name} (Recipes: import or teach)` : SAID[need.kind as keyof typeof SAID];
}

/** The pipelines by their names in the App ("Clients · Inquiries" is "Inquiries"); more than three, how many. */
function forWhich(names: string[]): string {
  if (names.length > 3) return `${names.length} of its pipelines`;
  return names.map((n) => `"${n.replace(/^.+? · /, "")}"`).join(", ");
}
