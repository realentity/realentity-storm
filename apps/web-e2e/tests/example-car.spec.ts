import { expect, test, type Page } from "@playwright/test";
import { installExample, openGate, pipelineIdOf, waitForRun } from "./support";

// M73-T6: the Car example through the UI: installed from the gallery, its vehicle and papers added on its pages, what
// runs out told (Telegram is a stand-in), and a paper's date put in the calendar once acted on at its gate.

/** A day from today, as a date field takes it. */
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function add(page: Page, appId: string, type: string, values: Record<string, string>, select: Record<string, string> = {}) {
  await page.goto(`/a/${appId}/${type}`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  for (const [label, value] of Object.entries(values)) await form.getByLabel(label, { exact: true }).fill(value);
  for (const [label, value] of Object.entries(select)) await form.getByLabel(label, { exact: true }).selectOption(value);
  await form.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: values.Name })).toBeVisible();
}

test("Car: a vehicle and its papers added, what runs out soon told once, a paper's date in the calendar after its gate", async ({
  page,
}) => {
  const appId = await installExample(page, "car");
  // Its checklist: the papers to add, Telegram and the calendar to set up.
  const checklist = page.getByTestId("app-checklist");
  await expect(checklist).toContainText("Your car's papers, added on its page");

  await add(page, appId, "vehicle", { Name: "Family car", Plate: "CA 1234 AB", Model: "Skoda Octavia", Year: "2019", km: "119400" });
  await add(
    page,
    appId,
    "paper",
    { Name: "Insurance", Vehicle: "Family car", Until: inDays(20), Cost: "310", Currency: "EUR", Provider: "Allianz" },
    { Kind: "insurance" },
  );
  await add(
    page,
    appId,
    "paper",
    { Name: "Inspection", Vehicle: "Family car", Until: inDays(5), Cost: "60", Currency: "EUR" },
    { Kind: "inspection" },
  );
  await add(page, appId, "paper", { Name: "Oil service", Vehicle: "Family car", "Due at km": "120000" }, { Kind: "service" });
  await add(
    page,
    appId,
    "paper",
    { Name: "Vignette", Vehicle: "Family car", Until: inDays(200), Cost: "50", Currency: "EUR" },
    { Kind: "vignette" },
  );

  // The papers by vehicle, what runs out first on top, the costs added up.
  await page.goto(`/a/${appId}/paper`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText("Inspection");
  await expect(page.getByTestId("entity-group").filter({ hasText: "Family car" }).getByTestId("group-total")).toContainText("420.00 EUR");
  // Due within 30 days: marked.
  await expect(rows.filter({ hasText: "Inspection" }).getByTestId("due-badge")).toHaveText("in 5 d");
  await expect(rows.filter({ hasText: "Insurance" }).getByTestId("due-badge")).toHaveText("in 20 d");
  await expect(rows.filter({ hasText: "Vignette" }).getByTestId("due-badge")).toHaveCount(0);

  // Papers due, run by hand: told once of each.
  await page.goto(`/apps/${appId}`);
  await page.getByRole("link", { name: "Papers due" }).first().click();
  await page.getByTestId("run-now").click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  const runId = page.url().split("/").pop()!;
  const run = await waitForRun(page, runId, "DONE");
  const told = (key: string) => run.steps.filter((s) => s.stepKey === key).map((s) => (s.input as { text: string }).text);
  expect(told("soon")).toHaveLength(2);
  expect(told("soon")).toContainEqual(expect.stringMatching(/^Inspection \(Family car\) runs out on .+: \d days left\.$/));
  expect(told("soon")).toContainEqual(expect.stringMatching(/^Insurance \(Family car\) runs out on .+: \d+ days left\.$/));
  expect(told("urgent")).toEqual([expect.stringMatching(/^Only \d days left: Inspection \(Family car\) runs out on /)]);
  expect(told("service")).toEqual(["Oil service (Family car) is due at 120000 km: 600 km to go."]);
  await expect(page.getByTestId("run-status")).toContainText("done");

  // Run again: nothing new to tell.
  await page
    .getByRole("link", { name: /Papers due/ })
    .first()
    .click();
  await page.getByTestId("run-now").click();
  await page.waitForURL((url) => url.pathname.startsWith("/runs/") && !url.pathname.endsWith(runId));
  const again = await waitForRun(page, page.url().split("/").pop()!, "DONE");
  expect(
    again.steps.filter((s) => ["soon", "urgent", "service", "renewed"].includes(s.stepKey) && s.status === "DONE" && s.itemIndex !== null),
  ).toEqual([]);

  // Paper in calendar, switched on: a paper's new date waits at its gate, then goes into the calendar.
  const calendarId = await pipelineIdOf(page, appId, "Paper in calendar");
  await page.goto(`/pipelines/${calendarId}`);
  // Google isn't connected in the browser tests (calendar.create is a stand-in): the page says so.
  await expect(page.getByText("This pipeline uses Google Calendar, which isn't connected:")).toBeVisible();
  await page.getByTestId("enable-pipeline").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  await page.goto(`/a/${appId}/paper`);
  await rows.filter({ hasText: "Vignette" }).getByRole("link", { name: "Vignette" }).click();
  const form = page.getByTestId("entity-form");
  await form.getByLabel("Until", { exact: true }).fill(inDays(400));
  await form.getByRole("button", { name: "Save" }).click();
  await openGate(page, "Paper in calendar", "event");
  await expect(page.getByTestId("payload")).toContainText("Runs out: Vignette");
  await expect(page.getByTestId("payload")).toContainText(`${inDays(400)}T09:00`);
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
});
