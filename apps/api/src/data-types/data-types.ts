import {
  isMineField,
  pipelineTypeUses,
  typeTitle,
  type AppDefinition,
  type CompiledDefinition,
  type DataAppView,
  type DataFieldView,
  type DataPipelineView,
  type DataType,
  type DataTypesView,
} from "@realentity/storm-shared";

/** One of my Apps as it is now, with its types' ids by acronym (null: not kept yet). */
export interface DataApp {
  appId: string;
  name: string;
  acronym: string;
  definition: AppDefinition;
  typeId: (type: string) => string | null;
}

/** One of my pipelines with the App it belongs to (by id). */
export interface DataPipeline {
  pipelineId: string;
  name: string;
  appId: string;
  definition: Pick<CompiledDefinition, "trigger" | "steps">;
}

/** A use chosen: which App reads it by which name, and which App's type (by acronym) fills it. */
export interface DataUse {
  appId: string;
  name: string;
  sourceAppId: string;
  sourceType: string;
}

/**
 * M68-T1: the Data page's view of my Apps, from what is kept: each App's types (by title, Apps and types in order),
 * their fields, their items' counts, the Apps that use each and the pipelines that read, write or watch it, its own
 * App's and those reading it through a use. Pure: the caller reads only the user's own.
 */
export function dataTypesOf(
  apps: readonly DataApp[],
  counts: readonly { appId: string; type: string; count: number }[],
  uses: readonly DataUse[],
  pipelines: readonly DataPipeline[],
): DataTypesView {
  const byId = new Map(apps.map((a) => [a.appId, a]));
  const touches = pipelines.map((p) => ({ pipeline: p, uses: pipelineTypeUses(p.definition) }));
  const pipelineView = (p: DataPipeline, how: DataPipelineView["how"], use?: string): DataPipelineView => ({
    pipelineId: p.pipelineId,
    name: p.name,
    appId: p.appId,
    app: byId.get(p.appId)?.name ?? "",
    how,
    ...(use ? { use } : {}),
  });
  /** How a pipeline touches a name of its App (a type of its own, or else a use), in the order reads, writes, watches. */
  const hows = (touched: (typeof touches)[number]["uses"], name: string): DataPipelineView["how"] =>
    (["reads", "writes", "watches"] as const).filter((how) => touched.some((t) => t.type === name && t.how === how));

  const view = (app: DataApp): DataAppView => ({
    appId: app.appId,
    app: app.name,
    acronym: app.acronym,
    types: Object.entries(app.definition.types)
      .map(([type, def]) => {
        const readers = uses.filter((u) => u.sourceAppId === app.appId && u.sourceType === type && byId.has(u.appId));
        const own = touches
          .filter((t) => t.pipeline.appId === app.appId)
          .map((t) => pipelineView(t.pipeline, hows(t.uses, type)))
          .filter((p) => p.how.length > 0);
        // Another App's pipelines read it by the use's name (only read: the compiler allows data.read alone of a use; an
        // App's uses and types never share a name).
        const through = readers.flatMap((u) =>
          touches
            .filter((t) => t.pipeline.appId === u.appId)
            .map((t) => pipelineView(t.pipeline, hows(t.uses, u.name), u.name))
            .filter((p) => p.how.length > 0),
        );
        return {
          typeId: app.typeId(type),
          type,
          title: typeTitle(def, type),
          count: counts.find((c) => c.appId === app.appId && c.type === type)?.count ?? 0,
          mine: def.mine,
          fields: Object.keys(def.fields).map((name) => fieldView(def, name)),
          usedBy: readers.flatMap((u) => {
            const reader = byId.get(u.appId);
            const use = reader?.definition.uses?.[u.name];
            return reader && use ? [{ appId: reader.appId, app: reader.name, use: u.name, fields: [...use.fields] }] : [];
          }),
          pipelines: [...own, ...through].sort((a, b) => a.app.localeCompare(b.app) || a.name.localeCompare(b.name)),
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title)),
  });
  return { apps: apps.map(view).sort((a, b) => a.app.localeCompare(b.app) || a.acronym.localeCompare(b.acronym)) };
}

function fieldView(type: DataType, name: string): DataFieldView {
  const field = type.fields[name];
  return {
    name,
    ...(field.label ? { label: field.label } : {}),
    kind: field.type,
    ...(field.of ? { of: field.of } : {}),
    ...(field.to ? { to: field.to } : {}),
    required: field.required,
    mine: isMineField(type, name),
    encrypted: field.encrypted === true,
  };
}
