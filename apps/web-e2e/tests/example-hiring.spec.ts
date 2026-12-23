import { expect, test } from "@playwright/test";
import { enablePipeline, installExample, openGate, openProposal, pipelineIdOf, waitForRun, withMailbox } from "./support";

// M73-T6: Hiring through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: two
// applying for the open role with their CVs, one for a role there isn't, a recruiter), a role added on its page; Check
// now: the applicants kept with their CVs and scored; one picked at the review, invited, the others declined, once
// approved; one declined moved back and invited from its page.
test("Hiring: applicants kept with their CVs and scored, one picked and invited, the others declined; another invited from its page", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withMailbox(page, "hiring", async () => {
    const appId = await installExample(page, "hiring");
    const [applications, invite] = await Promise.all(["Applications", "Invite"].map((name) => pipelineIdOf(page, appId, name)));
    const lastRun = async (pipelineId: string) => {
      await page.goto(`/pipelines/${pipelineId}`);
      await page.getByTestId("runs").getByRole("link").first().click();
      return page.url().split("/").pop()!;
    };
    const approve = async (pipeline: string, key: string) => {
      await openProposal(page, pipeline, key, 1);
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      await expect(page.getByTestId("decision")).toContainText("Approved");
    };
    try {
      await enablePipeline(page, invite);
      await page.goto(`/a/${appId}/role`);
      await page.getByTestId("add-entity").click();
      const add = page.getByTestId("add-form");
      await add.getByLabel("Name", { exact: true }).fill("Backend developer");
      await add.getByLabel("Description", { exact: true }).fill("APIs in Node.js for a small team, remote");
      await add.getByLabel("Must have", { exact: true }).fill("Node.js");
      await add.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name: "Backend developer" })).toBeVisible();

      // The applicants kept and scored, the best first; the recruiter skipped.
      await page.goto(`/a/${appId}/candidate`);
      await page.getByRole("button", { name: "Check now" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Check now" }).click();
      const runId = await lastRun(applications);
      await waitForRun(page, runId, "WAITING_FOR_USER");
      await page.goto(`/a/${appId}/candidate`);
      const rows = page.getByTestId("entity-row");
      await expect(rows).toHaveText([/^Ana Petrova.*88/, /^Bo Lin.*55/, /^Cy Moss.*0/]);
      await rows.filter({ hasText: "Ana Petrova" }).getByRole("link", { name: "Ana Petrova" }).click();
      await expect(page.getByTestId("entity-fields")).toContainText("Six years of Node.js and PostgreSQL");
      await expect(page.getByRole("link", { name: "Ana Petrova CV.pdf" })).toBeVisible();
      await page.goto(`/a/${appId}/candidate`);
      await rows.filter({ hasText: "Cy Moss" }).getByRole("link", { name: "Cy Moss" }).click();
      await expect(page.getByTestId("entity-fields")).toContainText("Applies for no open role.");

      // Ana picked: her invitation and the two declines, approved.
      await openGate(page, "Applications", "shortlist");
      const items = page.getByTestId("review-items").locator("label");
      await expect(items).toHaveCount(3);
      await page.getByRole("button", { name: "None" }).click();
      await items.filter({ hasText: "Ana Petrova" }).getByRole("checkbox").check();
      await page.getByTestId("approve-selection").click();
      await expect(page.getByTestId("decision")).toBeVisible();
      await approve("Applications", "invite");
      await page.goto("/inbox");
      const declines = page.getByTestId("batch").filter({ hasText: "decline" });
      await expect(declines.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
      for (const tick of await declines.getByTestId("batch-from-data-tick").all()) await tick.check();
      await declines.getByTestId("batch-approve").click();
      const run = await waitForRun(page, runId, "DONE");
      const mails = run.steps
        .filter((s) => (s.stepKey === "invite" || s.stepKey === "decline") && s.status === "DONE")
        .map((s) => `${s.stepKey} ${(s.input as { to: string }).to}`);
      expect(mails.sort()).toEqual(["decline bo@mail.example", "decline cy@mail.example", "invite ana@mail.example"]);
      await page.goto(`/a/${appId}/candidate`);
      await expect(rows.filter({ hasText: "Ana Petrova" }).getByRole("cell", { name: "Invited", exact: true })).toHaveCount(1);
      await expect(rows.getByRole("cell", { name: "Rejected", exact: true })).toHaveCount(2);

      // Bo moved back to new and invited from his page.
      const bo = rows.filter({ hasText: "Bo Lin" });
      await bo.getByRole("button", { name: "New", exact: true }).click();
      await expect(bo.getByRole("cell", { name: "New", exact: true })).toHaveCount(1);
      await bo.getByRole("link", { name: "Bo Lin" }).click();
      await page.getByRole("button", { name: "Invite", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Invite" }).click();
      const inviting = await lastRun(invite);
      await waitForRun(page, inviting, "WAITING_FOR_USER");
      // One email, not one per item: its gate by its step.
      await openGate(page, "Invite", "invite");
      await expect(page.getByTestId("payload")).toContainText("bo@mail.example");
      // His address came from the App's data, not from me: approved with it.
      await page.getByRole("checkbox", { name: /^Approve bo@mail\.example \(an address from a candidate\)/ }).check();
      await page.getByTestId("act").click();
      await page.getByTestId("act-confirm").click();
      await waitForRun(page, inviting, "DONE");
      await page.goto(`/a/${appId}/candidate`);
      await expect(bo.getByRole("cell", { name: "Invited", exact: true })).toHaveCount(1);
    } finally {
      await page.request.patch(`/api/pipelines/${invite}`, { data: { enabled: false } });
    }
  });
});
