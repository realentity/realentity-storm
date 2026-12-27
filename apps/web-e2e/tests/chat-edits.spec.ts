import { expect, test } from "@playwright/test";
import { type PipelineDetailView } from "@realentity/storm-shared";
import { testFixture } from "@realentity/storm-shared/example-files";
import { parse } from "yaml";
import { replayable } from "../src/test-replay";
import { createPipeline, installExample, unique } from "./support";

type Part = Record<string, unknown>;
const fieldsOf = (app: Part) =>
  Object.fromEntries(
    Object.entries((app.types ?? {}) as Record<string, { fields?: Part }>).map(([type, t]) => [type, Object.keys(t.fields ?? {}).sort()]),
  );

// M73-T7: the main edits, as the builder's cases ask them, its answers the ones recorded from a paid run
// (src/test-replay.ts): a change asked in an installed example App's chat, proposed, saved, and the App and its
// pipelines as recorded; a change asked in a pipeline's chat, saved as its next version.
for (const { name, description, file, recorded } of replayable("about")) {
  test(`changed with the App's chat: ${name}`, async ({ page }) => {
    const appId = await installExample(page, file!.replace(/^apps\/|\.yaml$/g, ""));
    await page.getByTestId("describe-change").click();
    await page.waitForURL(/\/builder\/[0-9a-f-]{36}$/);
    await page.getByTestId("builder-input").fill(description);
    await page.getByTestId("builder-send").click();
    const proposal = page.getByTestId("app-proposal");
    await expect(proposal).toHaveCount(1);
    await expect(proposal.getByTestId("app-proposal-part")).toHaveCount((recorded.app ? 1 : 0) + recorded.parts.length);
    await proposal.getByTestId("save-app-proposal").click();
    await expect(proposal).toContainText("Saved");

    // Saved as recorded: the App's types and fields, each pipeline it changed with its trigger and its steps.
    const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as {
      source: string;
      pipelines: { pipelineId: string; name: string }[];
    };
    if (recorded.app) expect(fieldsOf(parse(app.source) as Part)).toEqual(fieldsOf(recorded.app));
    for (const part of recorded.parts) {
      const saved = app.pipelines.find((p) => p.name === part.title);
      expect(saved, `${String(part.title)} in ${app.pipelines.map((p) => p.name).join(", ")}`).toBeTruthy();
      const pipeline = (await (await page.request.get(`/api/pipelines/${saved!.pipelineId}`)).json()) as PipelineDetailView;
      expect(pipeline.versions).toHaveLength(2);
      expect(pipeline.current!.definition.trigger).toMatchObject(part.trigger as Record<string, unknown>);
      // Its steps in order (the compiler adds a gate before a step with a side effect).
      const ids = (part.steps as { id: string }[]).map((s) => s.id);
      expect(pipeline.current!.definition.steps.map((s) => s.id).filter((id) => ids.includes(id))).toEqual(ids);
    }
  });
}

for (const { name, description, file, recorded } of replayable("current")) {
  test(`changed with the pipeline's chat: ${name}`, async ({ page }) => {
    const source = testFixture(file!).replace(/^title: .*$/m, (line) => `${line} ${unique("")}`.trimEnd());
    const pipeline = await createPipeline(page, source);
    await page.goto(`/pipelines/${pipeline.pipelineId}`);
    const chat = page.getByTestId("pipeline-chat");
    await chat.getByTestId("builder-input").fill(description);
    await chat.getByTestId("builder-send").click();
    const proposal = chat.getByTestId("builder-proposal");
    await expect(proposal).toContainText("Changes against v1");
    await proposal.getByTestId("builder-save").click();
    await expect(proposal).toContainText("saved as v2");
    const saved = (await (await page.request.get(`/api/pipelines/${pipeline.pipelineId}`)).json()) as PipelineDetailView;
    expect(saved.current!.definition.trigger).toMatchObject(recorded.parts[0].trigger as Record<string, unknown>);
  });
}
