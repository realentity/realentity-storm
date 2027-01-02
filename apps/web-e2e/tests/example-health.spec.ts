import { expect, test, type Page } from "@playwright/test";
import { TEST_TIME_ZONE, testDay } from "@realentity/storm-testing";
import {
  enablePipeline,
  installExample,
  openGate,
  pipelineIdOf,
  runNow,
  runOf,
  sendToBot,
  waitForRun,
  withTelegramBot,
  workerSeesBot,
} from "./support";

// M85-T3: Health through the UI (Telegram is a stand-in, src/test-telegram.ts; the calendar too, src/test-steps.ts).
// Medicines: Aspirin (taken now, 8 pills at today's refill) and Vitamin D added on the list; /med alone asks which,
// /med aspirin 2 logs two; the reminders: Aspirin due, 6 left told once. Checkups: one added for tomorrow, in the
// calendar once approved, told the evening before. /weight twice: the change since the last.

/** The time now in the tests' zone, as a medicine's time (HH:MM): due at once. */
function now(): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TEST_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date());
}

test("Health: medicines reminded at their time, a dose logged with /med, running low told once", async ({ page }) => {
  test.setTimeout(150_000);
  const appId = await installExample(page, "health");
  const [fromTelegram, reminders] = await Promise.all(["Dose from Telegram", "Medicine reminders"].map((name) => pipelineIdOf(page, appId, name)));
  const at = now();
  for (const medicine of [
    { name: "Aspirin", dose: "100 mg", times: at, count: "8" },
    { name: "Vitamin D", dose: "1 capsule", times: "", count: "" },
  ]) {
    await page.goto(`/a/${appId}/medicine`);
    await page.getByTestId("add-entity").click();
    const add = page.getByTestId("add-form");
    await add.getByLabel("Name", { exact: true }).fill(medicine.name);
    await add.getByLabel("Dose", { exact: true }).fill(medicine.dose);
    if (medicine.times) await add.getByLabel("Times", { exact: true }).fill(medicine.times);
    if (medicine.count) {
      await add.getByLabel("Refilled on", { exact: true }).fill(testDay(0));
      await add.getByLabel("Pills then", { exact: true }).fill(medicine.count);
    }
    await add.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: medicine.name })).toBeVisible();
  }

  await withTelegramBot(page, async () => {
    await enablePipeline(page, fromTelegram);
    try {
      await workerSeesBot(page);
      await sendToBot(page, "/med");
      expect(await toldBy(page, fromTelegram, 1)).toBe("Which one? /med with its name: Aspirin, Vitamin D");
      await sendToBot(page, "/med aspirin 2");
      expect(await toldBy(page, fromTelegram, 2)).toBe("Logged: Aspirin, 2 pills.");
    } finally {
      await page.request.patch(`/api/pipelines/${fromTelegram}`, { data: { enabled: false } });
    }

    const tell = async () => {
      const run = await waitForRun(page, await runNow(page, reminders), "DONE");
      return run.steps.filter((s) => s.stepKey === "tell" && s.status === "DONE").map((s) => (s.input as { text: string }).text);
    };
    const due = `💊 ${at} Aspirin, 100 mg`;
    expect(await tell()).toEqual([`${due}\n📦 Aspirin: 6 left, about 6 days: time to refill.`]);
    // Still due in its 15 minutes; its supply told once.
    expect(await tell()).toEqual([due]);
  });
  await page.goto(`/a/${appId}/supply`);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Aspirin");
  await expect(rows.getByRole("cell", { name: "6", exact: true })).toHaveCount(2);
});

test("Health: a checkup in the calendar once approved and told the day before; /weight kept with its change", async ({ page }) => {
  test.setTimeout(150_000);
  const appId = await installExample(page, "health");
  const [inCalendar, checkups, weight] = await Promise.all(
    ["Checkup in calendar", "Checkup reminders", "Weight from Telegram"].map((name) => pipelineIdOf(page, appId, name)),
  );
  await enablePipeline(page, inCalendar);

  await page.goto(`/a/${appId}/checkup`);
  await page.getByTestId("add-entity").click();
  const add = page.getByTestId("add-form");
  await add.getByLabel("Title", { exact: true }).fill("Dentist");
  await add.getByLabel("Kind", { exact: true }).selectOption("visit");
  await add.getByLabel("Date", { exact: true }).fill(testDay(1));
  await add.getByLabel("Time", { exact: true }).fill("10:30");
  await add.getByLabel("Place", { exact: true }).fill("Smile Clinic");
  await add.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Dentist" })).toBeVisible();
  await openGate(page, "Checkup in calendar", "event");
  await expect(page.getByTestId("payload")).toContainText(`${testDay(1)}T10:30`);
  await page.getByTestId("act").click();
  await page.getByTestId("act-confirm").click();
  await expect(page.getByTestId("decision")).toContainText("Approved");
  await page.request.patch(`/api/pipelines/${inCalendar}`, { data: { enabled: false } });

  await withTelegramBot(page, async () => {
    const evening = await waitForRun(page, await runNow(page, checkups), "DONE");
    expect(evening.steps.find((s) => s.stepKey === "tell")!.input).toEqual({ text: "🩺 Tomorrow at 10:30: Dentist, Smile Clinic" });

    await enablePipeline(page, weight);
    try {
      await workerSeesBot(page);
      await sendToBot(page, "/weight 82.3");
      // The first of this account (a run before it, on a database kept, may have left one: its change then).
      expect(await toldBy(page, weight, 1)).toMatch(/^Weight kept: 82\.3($| \()/);
      await sendToBot(page, "/weight 81,9");
      expect(await toldBy(page, weight, 2)).toBe("Weight kept: 81.9 (-0.4 since the last)");
    } finally {
      await page.request.patch(`/api/pipelines/${weight}`, { data: { enabled: false } });
    }
  });
  await page.goto(`/a/${appId}/measure`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await expect(page.getByTestId("entity-row")).toContainText("81.9");
});

/** The text the n-th run of the pipeline told, once it is done; a failed one says which step and why. */
async function toldBy(page: Page, pipelineId: string, n: number): Promise<string> {
  const runs = async () => ((await (await page.request.get(`/api/runs?pipelineId=${pipelineId}`)).json()) as { runId: string }[]).map((r) => r.runId);
  await expect.poll(async () => (await runs()).length, { timeout: 20_000 }).toBe(n);
  const newest = async () => {
    const all = await Promise.all((await runs()).map((id) => runOf(page, id)));
    return all.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))[0];
  };
  await expect.poll(async () => ["DONE", "FAILED"].includes((await newest()).status), { timeout: 30_000 }).toBe(true);
  const run = await newest();
  expect(run.steps.filter((s) => s.status === "FAILED").map((s) => `${s.stepKey}: ${JSON.stringify(s.error)}`)).toEqual([]);
  return (run.steps.find((s) => s.stepKey === "tell")!.input as { text: string }).text;
}
