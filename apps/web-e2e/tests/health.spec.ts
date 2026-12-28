import { createPrismaConnection } from "@realentity/storm-db";
import { expect, test } from "@playwright/test";
import { HEALTH_TOKEN } from "../src/stack";
import { unique } from "./support";

// M73-T5: the Health page (M26): the worker as Storm sees it, and what the server's own jobs report.
test("Health: the worker running, and each job's report: ok, a problem with its detail, none for too long", async ({ page }) => {
  const tag = unique("x").split(" ")[1];
  const report = async (name: string, ok: boolean, detail = "", maxAgeHours = 26) => {
    const sent = await page.request.post("/api/hooks/health", {
      headers: { "x-storm-health-token": HEALTH_TOKEN },
      data: { name, ok, detail, maxAgeHours },
    });
    expect(sent.status(), await sent.text()).toBeLessThan(300);
  };
  // Without the token, the endpoint isn't there.
  expect((await page.request.post("/api/hooks/health", { data: { name: "backup", ok: true } })).status()).toBe(404);

  await report(`backup-${tag}`, true, "made-up.tar.gz, 12 MB");
  await report(`restore-${tag}`, false, "the restored database has no Users table");
  await report(`disk-${tag}`, true, "", 2);
  // The disk check last reported three hours ago, every two hours expected: stale.
  const db = createPrismaConnection();
  try {
    await db.client.healthCheck.update({ where: { name: `disk-${tag}` }, data: { reportedAt: new Date(Date.now() - 3 * 3_600_000) } });
  } finally {
    await db.close();
  }

  await page.goto("/health");
  await expect(page.getByText("Worker", { exact: true }).locator("..")).toContainText("running");
  await expect(page.getByText("Worker", { exact: true }).locator("..")).toContainText("last seen");
  const row = (name: string) => page.getByTestId("health-check").filter({ hasText: `${name}-${tag}` });
  await expect(row("backup")).toContainText("ok");
  await expect(row("backup")).toContainText("made-up.tar.gz, 12 MB");
  await expect(row("backup")).toContainText("26 h");
  await expect(row("restore")).toContainText("problem");
  await expect(row("restore")).toContainText("the restored database has no Users table");
  await expect(row("disk")).toContainText("no report");
  await expect(row("disk")).toContainText("2 h");
});

// M79-T3: the worker's self-check on the Health page: its rows from the worker's start, Check now, where things are set up.
test("Health: the self-check's rows, Check now, and the way to where a thing is set up", async ({ page }) => {
  await page.goto("/health");
  const section = page.getByTestId("self-check");
  const row = (name: string) => section.getByTestId("self-check-row").filter({ hasText: name });
  // The worker checked when it started.
  await expect(row("Version and database")).toContainText("ok", { timeout: 60_000 });
  await expect(row("Version and database")).toContainText("the database migrated");
  await expect(row("Data folders")).toContainText("writable");
  await expect(section).toContainText("Last checked");

  await section.getByTestId("check-now").click();
  await expect(section.getByTestId("check-now")).toHaveText("Check now", { timeout: 60_000 });
  await expect(section.getByRole("alert")).toHaveCount(0);
  await expect(row("Secrets")).toBeVisible();

  await row("Secrets").getByRole("link", { name: "Credentials" }).click();
  await expect(page).toHaveURL(/\/credentials$/);
});

test("a page that isn't there says so, with the way back home", async ({ page }) => {
  await page.goto("/no-such-page");
  await expect(page.getByText("Not found")).toBeVisible();
  await page.getByRole("link", { name: "Back home" }).click();
  await expect(page).toHaveURL(/\/$/);
});
