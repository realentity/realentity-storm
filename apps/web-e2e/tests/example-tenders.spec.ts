import { expect, test } from "@playwright/test";
import { installExample, openGate, runOf, waitForRun } from "./support";

// M73-T6: Tenders through the UI: installed from the gallery, its profile added, Check now reading the portal and the
// feed, each call read and scored against the profile (the model is a stand-in, src/test-llm.ts), one picked and its
// form filled after its gate; another applied to from its own page. The portal, the feed and the forms are stand-ins.
test("Tenders: calls read and scored against the profile, one picked and its form filled after its gate, another applied to from its page", async ({
  page,
}) => {
  const appId = await installExample(page, "tenders");
  await page.goto(`/a/${appId}/profile`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Name", { exact: true }).fill("Acme Digital");
  await form.getByLabel("What we do", { exact: true }).fill("Websites and data tools for cities, a team of 12");
  await form.getByLabel("We look for", { exact: true }).fill("Public websites, open data");
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Acme Digital" })).toBeVisible();

  // Check now: three calls, each read and scored; the two worth a look wait to be picked.
  await page.goto(`/a/${appId}/tender`);
  await page.getByRole("button", { name: "Check now" }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const runId = page.url().split("/").pop()!;
  await waitForRun(page, runId, "WAITING_FOR_USER");
  await page.goto(`/a/${appId}/tender`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3);
  // The best first, with what the model read out of each call.
  await expect(rows.nth(0)).toContainText("City website rebuild");
  await expect(rows.nth(0)).toContainText("City of Plovdiv");
  await expect(rows.nth(0)).toContainText("120,000");
  await expect(rows.nth(0)).toContainText("86");
  await expect(rows.nth(1)).toContainText("Open data grant");
  await expect(rows.nth(2)).toContainText("Road salt supply");

  // Picked: the city's website only.
  await openGate(page, "Tenders", "shortlist");
  const items = page.getByTestId("review-items").locator("label");
  await expect(items).toHaveCount(2);
  await page.getByRole("button", { name: "None" }).click();
  await items.filter({ hasText: "City website rebuild" }).getByRole("checkbox").check();
  await page.getByTestId("approve-selection").click();
  await expect(page.getByTestId("decision")).toBeVisible();

  // Its form, filled from the profile, at its gate: acted on, it is prepared (the final button is the user's).
  await openGate(page, "Tenders", "apply");
  await expect(page.getByText("https://tenders.example/calls/101/apply")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Company from your profile" })).toHaveValue("Acme Digital");
  await expect(page.getByRole("textbox", { name: "Why you written for this job" })).toHaveValue(
    /^We fit "City website rebuild": We are Acme Digital/,
  );
  await expect(page.getByRole("checkbox", { name: /Stop before the final button/ })).toBeChecked();
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
  const run = await waitForRun(page, runId, "DONE");
  expect(run.steps.filter((s) => s.stepKey === "apply" && s.status === "DONE")).toHaveLength(1);
  await page.goto(`/a/${appId}/tender`);
  await expect(rows.filter({ hasText: "City website rebuild" }).getByRole("cell", { name: "Prepared", exact: true })).toHaveCount(1);

  // The grant applied to from its own page, asked first; its form after its gate, then prepared.
  await rows.filter({ hasText: "Open data grant" }).getByRole("link", { name: "Open data grant" }).click();
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByRole("dialog")).toContainText("Find and fill this call's form?");
  await page.getByRole("dialog").getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const applied = page.url().split("/").pop()!;
  await openGate(page, "Apply", "apply");
  await expect(page.getByText("https://grants.example/calls/7/apply")).toBeVisible();
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await waitForRun(page, applied, "DONE");
  await page.goto(`/a/${appId}/tender`);
  await expect(rows.filter({ hasText: "Open data grant" }).getByRole("cell", { name: "Prepared", exact: true })).toHaveCount(1);
  expect((await runOf(page, applied)).steps.find((s) => s.stepKey === "form")!.output).toMatchObject({ submit: "Submit application" });
});
