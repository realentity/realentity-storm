import { expect, test } from "@playwright/test";

// M40-T2: the gallery: examples with what they need, installed as an App with its pipelines; twice, two of them
test("the examples gallery: the starter first, an example installed twice under names of its own", async ({ page }) => {
  await page.goto("/apps");
  const cards = page.getByTestId("example-card");
  await expect(cards.first()).toHaveAttribute("data-example", "releases-to-read");
  await expect(cards.first().getByTestId("example-needs")).toContainText("Nothing: it works as it is.");
  // Row 54: the starter on its own, then the rest by their categories, by name.
  await expect(page.getByTestId("example-group")).toHaveCount(7);
  expect(await page.getByTestId("example-group").evaluateAll((els) => els.map((el) => el.getAttribute("data-category")))).toEqual([
    "Business",
    "DevOps",
    "Home & life",
    "Money",
    "News & web",
    "Publishing",
    "Work",
  ]);
  await expect(page.locator('[data-testid="example-group"][data-category="Money"] [data-testid="example-card"][data-example="bills"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="example-group"] [data-example="releases-to-read"]')).toHaveCount(0);
  const tables = page.locator('[data-testid="example-card"][data-example="tables"]');
  // M50: chosen when it is installed, never "a credential named …".
  await expect(tables.getByTestId("example-slot")).toHaveText("You choose: The database whose tables it counts (a user that may only read)");

  // Its map, before installing.
  await tables.getByTestId("example-map").click();
  await expect(tables.getByTestId("app-map")).toContainText("Growth");

  const before = ((await (await page.request.get("/api/apps")).json()) as { name: string }[]).map((a) => a.name);
  const expected = before.includes("Tables") ? /^Tables \d+$/ : /^Tables$/;
  const installed = async () => {
    await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
    return ((await (await page.request.get(`/api${new URL(page.url()).pathname}`)).json()) as { name: string }).name;
  };
  // Install asks first, saying what it adds; Cancel adds nothing.
  await tables.getByTestId("example-install").click();
  const summary = page.getByTestId("example-install-summary");
  await expect(summary).toContainText("Growth");
  await expect(summary).toContainText("Its pipelines start off");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(summary).toBeHidden();
  expect((await (await page.request.get("/api/apps")).json()) as unknown[]).toHaveLength(before.length);

  await tables.getByTestId("example-install").click();
  await page.getByTestId("example-install-confirm").click();
  expect(await installed()).toMatch(expected);

  // Installed: the card says so and opens it; installing again is a copy.
  await page.goto("/apps");
  const again = page.locator('[data-testid="example-card"][data-example="tables"]');
  await expect(again.getByTestId("example-installed")).toBeVisible();
  await expect(again.getByTestId("example-open")).toContainText("Open Tables");
  await expect(again.getByTestId("example-install")).toHaveText("Install a copy");
  await again.getByTestId("example-install").click();
  await expect(page.getByTestId("example-install-copy")).toContainText("this installs a second one");
  // M74-T3: under an acronym of its own: the one proposed, free, or the one written instead.
  await expect(page.getByTestId("example-install-acronym")).toHaveValue(/^tables_\d+$/);
  const chosen = `my_tables_${Date.now()}`;
  await page.getByTestId("example-install-acronym").fill(chosen);
  await page.getByTestId("example-install-confirm").click();
  expect(await installed()).toMatch(/^Tables \d+$/);
  const copy = (await (await page.request.get(`/api${new URL(page.url()).pathname}`)).json()) as { acronym: string };
  expect(copy.acronym).toBe(chosen);
  const pipelines = ((await (await page.request.get("/api/pipelines")).json()) as { name: string }[]).map((p) => p.name);
  // M74-T2c3: the copy's pipeline keeps its title: titles may repeat.
  expect(pipelines.filter((n) => n === "Growth").length).toBeGreaterThanOrEqual(2);
});

// M40-E1: the starter installed from the gallery, its pipeline run, its entities on its page, its checklist done
test("the starter: installed, tried, switched on and run; its releases on its page, its checklist gone", async ({ page }) => {
  await page.goto("/apps");
  await page.locator('[data-testid="example-card"][data-example="releases-to-read"]').getByTestId("example-install").click();
  await page.getByTestId("example-install-confirm").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appUrl = page.url();
  const appId = new URL(appUrl).pathname.split("/").pop()!;

  // Installed off: the page says its pipeline doesn't run by itself yet, and its tile on Home marks the App.
  const tile = page.locator(`[data-testid="app-tile"][href^="/a/${appId}/"]`);
  await expect(page.getByTestId("pipelines-off").getByTestId("pipeline-off")).toHaveCount(1);
  await page.goto("/");
  await expect(tile.getByTestId("app-nothing-on")).toBeVisible();
  await page.goto(appUrl);

  // Needs nothing: what is left is its pipeline, tried and switched on.
  const checklist = page.getByTestId("app-checklist");
  await expect(checklist.getByTestId("checklist-item")).toHaveCount(2);
  await expect(checklist).toContainText("2 of 2 left");

  // Tried: a dry run, which saves nothing.
  await checklist.getByTestId("checklist-item").first().getByRole("link", { name: "Do it" }).click();
  await page.waitForURL(/\/pipelines\/[0-9a-f-]{36}$/);
  await page.getByRole("button", { name: "Dry run" }).click();
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });
  await page.goto(appUrl);
  await expect(checklist).toContainText("1 of 2 left");

  // Switched on.
  await checklist.getByTestId("checklist-item").last().getByRole("link", { name: "Do it" }).click();
  await page.getByTestId("enable-pipeline").click();
  await page.getByTestId("confirm-enable").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  await page.goto(appUrl);
  await expect(page.getByTestId("app-checklist")).toHaveCount(0);
  await expect(page.getByTestId("pipelines-off")).toHaveCount(0);
  await page.goto("/");
  await expect(tile).toBeVisible();
  await expect(tile.getByTestId("app-nothing-on")).toHaveCount(0);

  // Run from its list's button: its releases there, new, to mark read.
  await page.goto(`/a/${appId}/release`);
  await expect(page.getByTestId("entity-row")).toHaveCount(0);
  await page.getByRole("button", { name: "Check now" }).click();
  await page.waitForURL(/\/runs\//);
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });
  await page.goto(`/a/${appId}/release`);
  await expect(page.getByTestId("entity-row")).toHaveCount(2);
  // M74-T4c: its stage by its title, moved by its button.
  await expect(page.getByTestId("entity-row").first().getByRole("cell", { name: "New", exact: true })).toHaveCount(1);
  await page.getByTestId("entity-row").first().getByRole("button", { name: "Read", exact: true }).click();
  await expect(page.getByTestId("entity-row").first().getByRole("cell", { name: "Read", exact: true })).toHaveCount(1);

  // The pipelines list by App: found by the App's name, under its heading, which opens it.
  const appName = ((await (await page.request.get(`/api/apps/${appId}`)).json()) as { name: string }).name;
  await page.goto("/pipelines");
  await page.getByTestId("pipelines-search").fill(appName);
  const heading = page.locator(`[data-testid="pipelines-group"]:has(a[href="/apps/${appId}"])`);
  await expect(heading).toBeVisible();
  await expect(heading).toContainText("1");
  await expect(page.getByTestId("pipeline-row").first()).toBeVisible();
  await page.getByTestId("pipelines-search").fill("no pipeline is called like this");
  await expect(page.getByTestId("pipeline-row")).toHaveCount(0);
});

// M48-E1: Tasks, Memos and Papers installed from the gallery; a task, a memo and a paper added by hand
test("Tasks, Memos and Papers: installed from the gallery, one of each added on its page", async ({ page }) => {
  const install = async (id: string) => {
    await page.goto("/apps");
    await page.locator(`[data-testid="example-card"][data-example="${id}"]`).getByTestId("example-install").click();
    await page.getByTestId("example-install-confirm").click();
    await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
    return new URL(page.url()).pathname.split("/").pop()!;
  };
  const add = async (appId: string, type: string, fill: (form: ReturnType<typeof page.getByTestId>) => Promise<void>, title: string) => {
    await page.goto(`/a/${appId}/${type}`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await fill(form);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    // Its key was made by Storm: the page's address ends with it.
    expect(page.url()).toMatch(new RegExp(`/a/${appId}/${type}/[a-z0-9]{12}$`));
  };

  const tasks = await install("tasks");
  await add(
    tasks,
    "task",
    async (form) => {
      await form.getByLabel("Title").fill("Renew the passport");
      await form.getByLabel("Due").fill("2026-12-01");
      // M76-T3: tags typed as chips, a comma (or Enter) after each.
      await form.getByLabel("Tag").fill("errands,travel");
    },
    "Renew the passport",
  );
  await expect(page.getByTestId("entity-fields")).toContainText(/errands.*travel/);
  await page.getByTestId("stage-move").filter({ hasText: "Done" }).click();
  await expect(page.getByTestId("stage-value")).toHaveText("Done");

  const memos = await install("memos");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await add(
    memos,
    "memo",
    async (form) => {
      await form.getByLabel("Title").fill("Wi-Fi at the cottage");
      await form.getByLabel("Text").fill("Network: Cottage, password on the router's back.");
      await form.getByLabel("Photo").setInputFiles({ name: "router.png", mimeType: "image/png", buffer: png });
      await expect(form.getByTestId("file-photo").getByRole("link", { name: "router.png" })).toBeVisible();
      await form.getByLabel("Tags").fill("cottage");
    },
    "Wi-Fi at the cottage",
  );
  // M65-T7: its list: the tag as a chip, the tag's chip and the day on the calendar beside it.
  await page.goto(`/a/${memos}/memo`);
  await expect(page.getByTestId("entity-row").getByTestId("value-chips")).toHaveText("cottage");
  await expect(page.getByTestId("filter-tags").locator('[data-value="cottage"]')).toContainText("1");
  await expect(page.getByTestId("filter-@firstSeen").getByTestId("calendar-month")).toBeVisible();

  const papers = await install("papers");
  await add(
    papers,
    "paper",
    async (form) => {
      await form.getByLabel("Title").fill("Washing machine");
      await form.getByLabel("Document").setInputFiles({ name: "receipt.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n") });
      await expect(form.getByTestId("file-document").getByRole("link", { name: "receipt.pdf" })).toBeVisible();
      await form.getByLabel("Warranty until").fill("2028-11-10");
    },
    "Washing machine",
  );
  await expect(page.getByTestId("entity-fields").last()).toContainText("receipt.pdf");
});
