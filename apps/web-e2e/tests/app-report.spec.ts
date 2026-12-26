import { ANY_OWNER, createPrismaConnection, dataItems } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { unique, openAppPage } from "./support";

// An App's report page: a tab of the App, its tiles with a share, a table by a field, the period picked
test("an App's report: tiles, a share and a table, opened from the menu", async ({ page }) => {
  const name = unique("Spending");
  const tag = name.split(" ")[1];
  const source = `
title: ${name}
types:
  expense:
    mine: true
    key: title
    fields:
      title: { type: text, required: true }
      amount: { type: number }
      kind: { type: enum, values: [food, travel] }
pages:
  - report: expense
    menu: { label: "Spent ${tag}" }
    tiles:
      - { label: Expenses, count: true }
      - { label: Spent, sum: amount }
      - { label: Travel, count: true, when: { kind: travel }, of: Expenses }
    tables:
      - { by: kind, columns: [Expenses, Spent] }
`;
  const created = await page.request.post("/api/apps", { data: { source } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  for (const values of [
    { title: "Lunch", amount: 12.5, kind: "food" },
    { title: "Dinner", amount: 30, kind: "food" },
    { title: "Train", amount: 45, kind: "travel" },
  ]) {
    const added = await page.request.post(`/api/apps/${appId}/pages/expense`, { data: { values } });
    expect(added.status(), await added.text()).toBe(201);
  }

  await openAppPage(page, `Spent ${tag}`);
  await expect(page.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");

  const tiles = page.getByTestId("report-tile");
  await expect(tiles).toHaveCount(3);
  await expect(tiles.nth(0)).toContainText("3");
  await expect(tiles.nth(1)).toContainText("87.5");
  await expect(tiles.nth(2)).toContainText("33% of Expenses");

  const rows = page.getByTestId("report-table").locator("tbody tr");
  await expect(rows).toHaveText([/food\s*2\s*42\.5/, /travel\s*1\s*45/]);

  await page.getByRole("button", { name: "All time" }).click();
  await expect(page.getByRole("button", { name: "All time" })).toHaveAttribute("aria-pressed", "true");
  await expect(tiles.nth(0)).toContainText("3");
});

// M73-T5: the report's other shapes: stages reached (and a share of them), a trend by week, a table by bands of a
// number, and the period picked from its own.
test("a report of stages reached, a trend by week and a table by score bands, over 30 days or 90", async ({ page }) => {
  const name = unique("Job hunt");
  const tag = name.split(" ").at(-1)!;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  job:
    key: url
    stages:
      field: status
      initial: new
      states: [new, applied, responded]
      moves:
        - { from: new, to: [applied] }
        - { from: applied, to: [responded] }
    fields:
      url: { type: url, required: true }
      score: { type: number }
pages:
  - list: job
  - report: job
    menu: { label: "Hunt ${tag}" }
    periods: [30, 90]
    tiles:
      - { label: Found, count: true }
      - { label: Applied, reached: applied }
      - { label: Replied, reached: responded, of: Applied }
    trends:
      - { label: Found, count: true, every: week }
    tables:
      - { by: score, label: By score band, bands: [80, 60, 0], columns: [Found, Applied] }
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  // Five jobs found 2, 5, 10, 20 and 60 days ago, each as far as it got.
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);
  const reached = (n: number, states: string[]) => Object.fromEntries(states.map((s) => [s, day(n).toISOString()]));
  const db = createPrismaConnection();
  try {
    const { typeId } = await db.client.appType.findUniqueOrThrow({ where: { appId_acronym: { appId, acronym: "job" } } });
    const job = (n: number, score: number, states: string[]) => ({
      key: `https://jobs.example.org/${tag}/${n}`,
      value: { url: `https://jobs.example.org/${tag}/${n}`, score },
      stage: states.at(-1)!,
      stageDates: reached(n, states),
      firstSeenAt: day(n),
      lastSeenAt: day(n),
    });
    await dataItems.createMany(db.client, ANY_OWNER, { typeId }, [
      job(2, 85, ["new", "applied", "responded"]),
      job(5, 70, ["new", "applied"]),
      job(10, 65, ["new"]),
      job(20, 30, ["new"]),
      job(60, 90, ["new", "applied"]),
    ]);
  } finally {
    await db.close();
  }

  await openAppPage(page, `Hunt ${tag}`);
  await expect(page.getByRole("button", { name: "30 days" })).toHaveAttribute("aria-pressed", "true");
  const tiles = page.getByTestId("report-tile");
  // In the last 30 days: four found, two of them applied to, and one of those answered.
  await expect(tiles).toHaveText([/Found\s*4/i, /Applied\s*2/i, /Replied\s*1\s*50% of Applied/i]);
  const rows = page.getByTestId("report-table").locator("tbody tr");
  await expect(rows).toHaveText([/80\+\s*1\s*1/, /60–80\s*2\s*1/, /0–60\s*1\s*0/]);
  const trend = page.getByTestId("report-trend");
  await expect(trend).toContainText("by week");
  await expect(trend.getByRole("img", { name: "Found by week" })).toBeVisible();
  // M73-T5: a count's axis on whole numbers (it was 0.00, 1.10, 2.20).
  // The y-axis's labels, at its left edge (the last date is right-aligned too).
  const ticks = await trend.locator('svg text[text-anchor="end"][x="46"]').allTextContents();
  expect(ticks.length).toBeGreaterThanOrEqual(2);
  expect(ticks.every((t) => /^\d+$/.test(t))).toBe(true);

  // Over 90 days the one found 60 days ago counts too.
  await page.getByRole("button", { name: "90 days" }).click();
  await expect(page.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(tiles).toHaveText([/Found\s*5/i, /Applied\s*3/i, /Replied\s*1\s*33% of Applied/i]);
  await expect(rows).toHaveText([/80\+\s*2\s*2/, /60–80\s*2\s*1/, /0–60\s*1\s*0/]);
});
