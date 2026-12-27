import { addedByHand, isRefField, selectSourceOf, type AppDefinition } from "./app";
import { listPageOf, typeTitle } from "./app-pages";
import { reportPagesOf } from "./app-report";
import { type CompiledDefinition, type Trigger } from "./pipeline";
import { titleFromAcronym } from "./storm-signature";

/**
 * M37-T4: how an App and its pipelines connect, as a map in four columns: what starts the pipelines, the pipelines,
 * the types, the pages. A pipeline writes a type (data.save, a step whose contract writes it) and reads one (data.read,
 * a contract of a type of mine); a type's change starts the pipelines that watch it (entity.changed); a page's button
 * starts one (`run:` of its actions, entity.action).
 */

export type AppMapEdgeKind = "starts" | "writes" | "reads" | "watches" | "shows";

export interface AppMapNode {
  /** trigger:<pipelineId>, pipeline:<pipelineId>, type:<name>, use:<name>, list:<type>, view:<type>. */
  id: string;
  label: string;
  /** A second line: a pipeline's trigger, a type's count. */
  detail?: string;
}

export interface AppMapView {
  triggers: AppMapNode[];
  pipelines: (AppMapNode & { pipelineId: string; enabled: boolean })[];
  types: (AppMapNode & { type: string; entities: number })[];
  /** M66-T4: another App's types it reads (`uses:`), drawn by its types: what reads each. */
  uses: (AppMapNode & { use: string })[];
  pages: (AppMapNode & { type: string; kind: "list" | "view" | "report" })[];
  edges: { from: string; to: string; kind: AppMapEdgeKind; label?: string }[];
}

export interface AppMapPipeline {
  pipelineId: string;
  name: string;
  /** M74-T2c2: what the App's buttons name it by. */
  acronym: string;
  enabled: boolean;
  definition: Pick<CompiledDefinition, "trigger" | "steps">;
}

/** A pipeline's trigger, said as the map says it; null for those drawn as an arrow (an entity's change or button). */
export function triggerLabel(trigger: Trigger): string | null {
  if (trigger === "manual") return "by hand";
  if ("schedule" in trigger) return `on a schedule: ${trigger.schedule}`;
  if ("webhook" in trigger) return "a call from the Internet";
  switch (trigger.on) {
    case "entity.changed":
    case "entity.action":
      return null;
    case "run.finished":
      return `after ${trigger.pipeline}`;
    case "email.classified":
      return trigger.label ? `an email: ${trigger.label.join(", ")}` : "an email";
    case "recipe.broken":
      return "a broken recipe";
    case "flow.later":
      return "later, from another pipeline";
    case "telegram.command":
      return `/${trigger.command} on Telegram`;
  }
}

/** M68-T1: how a pipeline touches a type it names, as the map draws it and the Data page lists it. */
export interface PipelineTypeUse {
  /** The type as written: one of its App's own, or a use's name. */
  type: string;
  how: "reads" | "writes" | "watches";
  /** watches: into which stage, or which field. */
  label?: string;
}

/**
 * The types a pipeline reads (data.read), writes (data.save; data.mapTo, M68-T1: it puts items onto the type) and
 * watches (entity.changed), as written; a template names none. Each once per way.
 */
export function pipelineTypeUses(definition: Pick<CompiledDefinition, "trigger" | "steps">): PipelineTypeUse[] {
  const found: PipelineTypeUse[] = [];
  const add = (use: PipelineTypeUse) => {
    if (!found.some((f) => f.type === use.type && f.how === use.how)) found.push(use);
  };
  const trigger = definition.trigger;
  if (typeof trigger === "object" && "on" in trigger && trigger.on === "entity.changed") {
    const label = trigger.stage ? `into ${trigger.stage}` : trigger.field;
    add({ type: trigger.type, how: "watches", ...(label ? { label } : {}) });
  }
  for (const step of definition.steps) {
    const named = typeof step.with?.type === "string" && !step.with.type.includes("{{") ? step.with.type : undefined;
    if (!named) continue;
    if (step.type === "data.save" || step.type === "data.mapTo") add({ type: named, how: "writes" });
    if (step.type === "data.read") add({ type: named, how: "reads" });
  }
  return found;
}

export function appMap(
  app: AppDefinition,
  pipelines: AppMapPipeline[],
  entities: Record<string, number>,
  /** M66-T4: each use, by the App and type chosen for it ("Bills › Bill"); null: not chosen yet. */
  chosen: Record<string, string | null> = {},
): AppMapView {
  const types = Object.keys(app.types);
  const uses = Object.keys(app.uses ?? {});
  const edges: AppMapView["edges"] = [];
  const edge = (from: string, to: string, kind: AppMapEdgeKind, label?: string) => {
    if (!edges.some((e) => e.from === from && e.to === to && e.kind === kind)) edges.push({ from, to, kind, ...(label ? { label } : {}) });
  };
  const triggers: AppMapNode[] = [];
  const byAcronym = new Map(pipelines.map((p) => [p.acronym, p]));

  for (const pipeline of pipelines) {
    const id = `pipeline:${pipeline.pipelineId}`;
    const label = triggerLabel(pipeline.definition.trigger);
    if (label) {
      triggers.push({ id: `trigger:${pipeline.pipelineId}`, label });
      edge(`trigger:${pipeline.pipelineId}`, id, "starts");
    }
    for (const use of pipelineTypeUses(pipeline.definition)) {
      if (types.includes(use.type)) {
        if (use.how === "watches") edge(`type:${use.type}`, id, "watches", use.label);
        if (use.how === "writes") edge(id, `type:${use.type}`, "writes");
        if (use.how === "reads") edge(`type:${use.type}`, id, "reads");
      // A use is only read (data.read alone, the compiler says).
      } else if (uses.includes(use.type)) edge(`use:${use.type}`, id, "reads");
    }
  }

  // The pages' buttons (M74-T2c2: by the acronym of one of its pipelines): a list's start its pipeline; an entity's start
  // one triggered by entity.action.
  for (const page of app.pages) {
    if ("list" in page && types.includes(page.list)) {
      for (const action of (page).actions) {
        const pipeline = byAcronym.get(action.run);
        if (pipeline) edge(`list:${page.list}`, `pipeline:${pipeline.pipelineId}`, "starts", action.label);
      }
    }
    if ("view" in page && types.includes(page.view)) {
      for (const action of (page).actions) {
        const pipeline = byAcronym.get(action.run);
        if (pipeline) edge(`view:${page.view}`, `pipeline:${pipeline.pipelineId}`, "starts", action.label);
      }
    }
  }
  for (const pipeline of pipelines) {
    const trigger = pipeline.definition.trigger;
    if (typeof trigger !== "object" || !("on" in trigger) || trigger.on !== "entity.action") continue;
    const id = `pipeline:${pipeline.pipelineId}`;
    if (edges.some((e) => e.to === id && e.from.startsWith("view:"))) continue;
    // A button that names it isn't on a page yet: from the entity's page of its type (or of every type).
    for (const type of trigger.type ? [trigger.type] : types) if (types.includes(type)) edge(`view:${type}`, id, "starts", "a button");
  }

  const pages: AppMapView["pages"] = [];
  for (const type of types) {
    const list = listPageOf(app, type);
    pages.push({ id: `list:${type}`, type, kind: "list", label: list.label, detail: list.menu ? "list, in the menu" : "list" });
    pages.push({ id: `view:${type}`, type, kind: "view", label: `a ${typeTitle(app.types[type], type)}`, detail: "its own page" });
    edge(`type:${type}`, `list:${type}`, "shows");
    edge(`type:${type}`, `view:${type}`, "shows");
  }
  // M66-T4: a type's ref to a use; M76: a field's select of one.
  for (const type of types)
    for (const field of Object.values(app.types[type].fields)) {
      const from = isRefField(field) ? undefined : selectSourceOf(field)?.from;
      if (from && uses.includes(from)) edge(`use:${from}`, `type:${type}`, "reads", "a select");
    }
  for (const type of types)
    for (const field of Object.values(app.types[type].fields)) if (field.to && uses.includes(field.to)) edge(`use:${field.to}`, `type:${type}`, "reads", "a ref");
  for (const report of reportPagesOf(app)) {
    if (!types.includes(report.type)) continue;
    pages.push({ id: `report:${report.type}`, type: report.type, kind: "report", label: report.label, detail: "report, in the menu" });
    edge(`type:${report.type}`, `report:${report.type}`, "shows");
  }

  return {
    triggers,
    pipelines: pipelines.map((p) => ({
      id: `pipeline:${p.pipelineId}`,
      pipelineId: p.pipelineId,
      label: p.name,
      enabled: p.enabled,
      detail: p.enabled ? undefined : "off",
    })),
    types: types.map((type) => ({
      id: `type:${type}`,
      type,
      // M74-T4b2: what people read, its title; the type by its acronym.
      label: typeTitle(app.types[type], type),
      entities: entities[type] ?? 0,
      detail: `${entities[type] ?? 0} kept${app.types[type].mine ? " · mine" : addedByHand(app, type) ? " · added by hand too" : ""}`,
    })),
    uses: uses.map((use) => ({ id: `use:${use}`, use, label: titleFromAcronym(use), detail: chosen[use] ? `from ${chosen[use]}` : "not chosen yet" })),
    pages,
    edges,
  };
}
