import { type PipelineSummaryView } from "@realentity/storm-shared";

export interface PipelineGroup {
  app: { appId: string; name: string };
  pipelines: PipelineSummaryView[];
}

/**
 * The pipelines list by App (M77-T3c2: every pipeline is in one): the Apps by name; within each, by name. `query` keeps the pipelines
 * whose name or App's name has it (any case); an App's name matching keeps all of its pipelines.
 */
export function groupByApp(pipelines: readonly PipelineSummaryView[], query = ""): PipelineGroup[] {
  const wanted = query.trim().toLowerCase();
  const matches = (p: PipelineSummaryView) =>
    !wanted || p.name.toLowerCase().includes(wanted) || p.app.name.toLowerCase().includes(wanted);
  const groups = new Map<string, PipelineGroup>();
  for (const p of pipelines.filter(matches)) {
    if (!groups.has(p.app.appId)) groups.set(p.app.appId, { app: p.app, pipelines: [] });
    groups.get(p.app.appId)!.pipelines.push(p);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  for (const group of groups.values()) group.pipelines.sort((a, b) => byName(a.name, b.name));
  return [...groups.values()].sort((a, b) => byName(a.app.name, b.app.name));
}
