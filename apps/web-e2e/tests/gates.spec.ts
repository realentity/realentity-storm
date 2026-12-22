import { expect, test, type Page } from "@playwright/test";
import type { DocumentView } from "@realentity/storm-shared";
import { createPipeline, pdfWithText, startRun, unique } from "./support";

// M73-T5: the gates no browser test had clicked: gate.review picking items, and http.request, calendar.create and
// browser.upload waiting at theirs. The outside steps are stand-ins (src/test-steps.ts) that answer with what they got.

/** The Inbox entry of a step's proposal, opened once the run reaches it. */
async function openGate(page: Page, pipelineName: string, stepKey: string): Promise<void> {
  await page.goto("/inbox");
  const link = page.getByRole("link", { name: new RegExp(`${pipelineName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · ${stepKey}`) });
  await expect(link).toBeVisible({ timeout: 20_000 });
  await link.click();
}

/** A step's output, as the run page shows it once the step is opened. */
async function stepOutput(page: Page, runId: string, type: string): Promise<void> {
  await page.goto(`/runs/${runId}`);
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 20_000 });
  await page.getByTestId("timeline").locator("tr", { hasText: type }).first().click();
}

test("gate.review: none picked, then one, and the run goes on with that one only", async ({ page }) => {
  const name = unique("Shortlist");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
steps:
  - id: posts
    type: test.search
    with: { query: dotnet }
  - id: more
    type: data.map
    with: { from: "{{posts.items}}", expression: "$" }
  - id: pick
    type: gate.review
    with: { items: "{{more.items}}", title: Which to answer }
  - id: picked
    type: data.map
    with: { from: "{{pick.selected}}", expression: "title" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await openGate(page, name, "pick");
  const items = page.getByTestId("review-items").locator("label");
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText("Senior .NET");
  await expect(page.getByTestId("approve-selection")).toHaveText("Continue with 2 selected");
  await page.getByRole("button", { name: "None" }).click();
  await expect(page.getByTestId("approve-selection")).toHaveText("Continue with 0 selected");
  await items.nth(1).getByRole("checkbox").check();
  await expect(page.getByTestId("approve-selection")).toHaveText("Continue with 1 selected");
  await page.getByTestId("approve-selection").click();
  await expect(page.getByTestId("decision")).toBeVisible();
  // Decided: the one left out shown faded, the box no longer to be changed.
  await expect(items.nth(0).getByRole("checkbox")).toBeDisabled();
  await expect(items.nth(0).getByRole("checkbox")).not.toBeChecked();
  await expect(items.nth(1).getByRole("checkbox")).toBeChecked();

  await expect
    .poll(
      async () => {
        const detail = (await (await page.request.get(`/api/runs/${run.runId}`)).json()) as {
          status: string;
          steps: { stepKey: string; output: unknown }[];
        };
        return detail.status === "DONE" ? (detail.steps.find((s) => s.stepKey === "picked")?.output as { items: unknown[] }).items : null;
      },
      { timeout: 20_000 },
    )
    .toEqual([{ value: "Lead .NET" }]);
});

test("http.request at its gate: the body edited, then sent as edited", async ({ page }) => {
  const name = unique("File an issue");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
policy: { allowedDomains: [api.example.com] }
steps:
  - id: issue
    type: http.request
    with:
      method: POST
      url: https://api.example.com/repos/storm/issues
      body: { title: "The nightly check failed", labels: [storm] }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await openGate(page, name, "issue");
  await expect(page.getByTestId("payload")).toContainText("https://api.example.com/repos/storm/issues");
  await expect(page.getByTestId("targets")).toContainText("api.example.com");
  await page.getByTestId("edit-payload").click();
  await page.getByTestId("field-body").fill('{ "title": "The nightly check failed twice", "labels": ["storm"] }');
  await page.getByTestId("act").click();
  await expect(page.getByRole("dialog")).toContainText("edited: body");
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved with edits");

  await stepOutput(page, run.runId, "http.request");
  await expect(page.getByTestId("timeline")).toContainText('"title": "The nightly check failed twice"');
  await expect(page.getByTestId("timeline")).toContainText('"status": 201');
});

test("calendar.create at its gate: its guest shown as a target, the event made once acted on", async ({ page }) => {
  const name = unique("Interview");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
policy: { allowedRecipients: [ana@acme.test] }
steps:
  - id: event
    type: calendar.create
    with: { title: "Interview: Acme", start: "2027-01-15T10:00", attendees: [ana@acme.test] }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await openGate(page, name, "event");
  await expect(page.getByTestId("payload")).toContainText("Interview: Acme");
  await expect(page.getByTestId("payload")).toContainText("2027-01-15T10:00");
  await expect(page.getByTestId("targets")).toContainText("ana@acme.test");
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");

  await stepOutput(page, run.runId, "calendar.create");
  await expect(page.getByTestId("timeline")).toContainText('"invited": [');
  await expect(page.getByTestId("timeline")).toContainText('"created": true');
});

test("browser.upload at its gate: the stored document it uploads, named by its file, sent once acted on", async ({ page }) => {
  const title = unique("CV upload");
  const uploaded = await page.request.post("/api/documents", {
    multipart: { title, file: { name: "Ana CV.pdf", mimeType: "application/pdf", buffer: pdfWithText("Ana Petrova, .NET developer") } },
  });
  expect(uploaded.status(), await uploaded.text()).toBe(201);
  const document = (await uploaded.json()) as DocumentView;
  const name = unique("Upload a CV");
  const pipeline = await createPipeline(
    page,
    `title: ${name}
policy: { allowedDomains: [jobs.example.org] }
steps:
  - id: cv
    type: file.read
    with: { document: ${document.acronym} }
  - id: upload
    type: browser.upload
    with: { url: https://jobs.example.org/apply, field: "#cv", file: "{{cv}}", submit: "button[type=submit]" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await openGate(page, name, "upload");
  await expect(page.getByTestId("payload")).toContainText("https://jobs.example.org/apply");
  await expect(page.getByTestId("payload")).toContainText("Ana CV.pdf");
  await expect(page.getByTestId("targets")).toContainText("jobs.example.org");
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");

  await stepOutput(page, run.runId, "browser.upload");
  await expect(page.getByTestId("timeline")).toContainText('"uploaded": true');
  await expect(page.getByTestId("timeline")).toContainText("Ana CV.pdf");
});
