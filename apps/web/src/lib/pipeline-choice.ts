import { type PipelineSummaryView } from "@realentity/storm-shared";

/** A pipeline of the user's, as a picker lists it: by its title; `ref`, what the text names it by (M74-T2c2). */
export interface PipelineChoice {
  id: string;
  name: string;
  ref: string;
}

/**
 * M74-T2c2: a saved pipeline as a text in App `appId` (null: none yet, a new App's) names it: by its acronym when it is
 * of the same App, else `app/pipeline` (M77-T3c2: every saved pipeline is in an App).
 */
export function pipelineChoice(p: PipelineSummaryView, appId: string | null): PipelineChoice {
  const ref = p.app.appId === appId ? p.acronym : `${p.app.acronym}/${p.acronym}`;
  return { id: p.pipelineId, name: p.name, ref };
}
