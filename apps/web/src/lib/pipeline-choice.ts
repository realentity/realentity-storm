import { type PipelineSummaryView } from "@realentity/storm-shared";

/** A pipeline of the user's, as a picker lists it: by its title; `ref`, what the text names it by (M74-T2c2). */
export interface PipelineChoice {
  id: string;
  name: string;
  ref: string;
}

/**
 * M74-T2c2: a saved pipeline as a text in App `appId` (null: none) names it: by its acronym when it is of the same App
 * (or both of none), else `app/pipeline`.
 */
export function pipelineChoice(p: PipelineSummaryView, appId: string | null): PipelineChoice {
  const ref = !p.app || p.app.appId === appId ? p.acronym : `${p.app.acronym}/${p.acronym}`;
  return { id: p.pipelineId, name: p.name, ref };
}
