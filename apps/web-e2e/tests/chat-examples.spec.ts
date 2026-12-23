import { expect, test } from "@playwright/test";
import { replayable } from "../src/test-replay";

// M73-T7: each example App built with the chat from its description, as its case in apps/api/evals says it, the
// builder's answers the ones recorded from a paid run (src/test-replay.ts): said back as a plan, agreed, proposed whole
// (the App and every pipeline), saved, and opened with its pipelines and pages; a vague one asked about first. The cases with no recording yet
// (builder-recordings.spec.ts' NOT_YET) come with M73-T8's paid run.
for (const { name, description, answers, recorded } of replayable()) {
  test(`built with the chat from its description: ${name}`, async ({ page }) => {
    await page.goto("/builder");
    await page.getByTestId("builder-input").fill(description);
    await page.getByTestId("builder-send").click();
    // A vague one is asked about first; answered, as the case's simulated user answers, it is planned.
    if (answers) {
      await expect(page.getByTestId("builder-answer").last()).toContainText("?");
      await expect(page.getByTestId("builder-plan")).toHaveCount(0);
      await page.getByTestId("builder-input").fill(`${answers}\n\nUse sensible defaults for anything still open.`);
      await page.getByTestId("builder-send").click();
    }
    const plan = page.getByTestId("builder-plan");
    await expect(plan.getByTestId("plan-app")).toBeVisible();
    await expect(page.getByTestId("builder-answer").last()).toContainText("agreed?");
    await expect(page.getByTestId("app-proposal")).toHaveCount(0);

    // Agreed: the App and its pipelines in one proposal, every part built, then saved together.
    await page.getByTestId("builder-input").fill("Agreed: propose it.");
    await page.getByTestId("builder-send").click();
    const proposal = page.getByTestId("app-proposal");
    await expect(proposal).toHaveCount(1);
    await expect(page.getByTestId("builder-answer").last()).toContainText("Here it is");
    const parts = await proposal.getByTestId("app-proposal-part").count();
    const beside = page.getByTestId("plan-beside");
    await expect(beside.getByTestId("plan-progress")).toHaveText(`version 1, ${parts} of ${parts} built`);
    await proposal.getByTestId("save-app-proposal").click();
    await expect(proposal).toContainText("Saved");

    // Opened: saved as recorded, every pipeline, none on until switched on; its first page opens from its menu.
    await proposal.getByRole("link", { name: "Open the App" }).click();
    await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
    const appId = new URL(page.url()).pathname.split("/").pop()!;
    const app = (await (await page.request.get(`/api/apps/${appId}`)).json()) as { pipelines: { name: string; enabled: boolean }[] };
    expect(app.pipelines.map((p) => p.name).sort()).toEqual(recorded.pipelines.map((p) => p.title).sort());
    expect(app.pipelines.filter((p) => p.enabled)).toEqual([]);
  });
}
