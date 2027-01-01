import { expect, test } from "@playwright/test";
import { acronymOf, createPipeline, REPLIES, startRun, unique } from "./support";

// M30: an App, its type's entities, a version that would break its pipeline, a type drafted from a dry run
test("an App keeps its entities, refuses a version that breaks its pipeline, and drafts a type from a source", async ({ page }) => {
  const name = unique("Disks");
  const app = `title: ${name}
icon: cpu
types:
  disk:
    key: id                # one per shop's product id
    titleField: name
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
      price: { type: money, currency: currency }
      currency: { type: text }
      wanted: { type: yesno, mine: true }
`;
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(app);
  await page.getByTestId("save-app").click();
  // Saved: its own page (the editor shows the name before the save is done).
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name })).toBeVisible();

  const pipeline = await createPipeline(
    page,
    `title: ${unique("Disk prices")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: disk
      items:
        - { id: a, name: "WD Purple 8TB", price: "399", currency: BGN, url: "https://shop.example.org/a" }
        - { id: b, name: "Seagate SkyHawk 8TB", price: 419.5, currency: BGN, url: "https://shop.example.org/b" }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });

  await page.goto("/apps");
  await page.getByTestId("app-card").filter({ hasText: name }).click();
  const entities = page.getByTestId("entities");
  await expect(entities.locator("tbody tr")).toHaveCount(2);
  await expect(entities).toContainText("WD Purple 8TB");
  await expect(entities).toContainText("399");
  await expect(page.getByRole("link", { name: pipeline.name })).toBeVisible();
  // M34-T4: url is in the items, not in the type: suggested, as a url.
  await expect(page.getByTestId("app-drift")).toContainText("Disk · url");
  await expect(page.getByTestId("app-drift")).toContainText("url");
  await expect(page.getByTestId("describe-change")).toBeVisible();

  // Dropping a field the pipeline doesn't name is fine; renaming its type isn't.
  // M35-T1: the designer says so while typing, before Save.
  await page.getByTestId("edit-app").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(app.replace("  disk:", "  drive:"));
  await expect(page.getByTestId("broken-pipelines")).toContainText(pipeline.name);
  await page.getByTestId("save-app").click();
  await expect(page.getByRole("alert")).toContainText(`It would break "${pipeline.name}"`);
  await expect(page.getByRole("alert")).toContainText('has no type "disk"');

  // A type from what the source really gives.
  await page.getByTestId("tab-types").click();
  await page.getByTestId("draft-from-run").click();
  await page.getByLabel("Pipeline to try").selectOption({ label: pipeline.name });
  await page.getByTestId("try-source").click();
  await page.getByTestId("draft-type").getByRole("button", { name: "save" }).click({ timeout: 20_000 });
  const draftRow = (field: string) => page.getByTestId("draft-row").filter({ has: page.locator(`input[value="${field}"]`) });
  await expect(page.getByTestId("draft-key")).toHaveValue("id");
  await expect(draftRow("url").getByTestId("draft-kind")).toContainText("url");
  // "399" and 419.5 next to a currency: money, its currency the code.
  await expect(draftRow("price").getByTestId("draft-kind")).toContainText("money · always · in currency");
  // M74-T4b2: named as people read it, kept by its acronym.
  await page.getByLabel("Type name").fill("Offer");
  await expect(page.getByTestId("draft-type-key")).toHaveText("as offer");
  await page.getByTestId("add-type").click();
  await expect(page.getByTestId("type-name").last()).toHaveValue("offer");
  await page.getByTestId("tab-yaml").click();
  await expect(page.getByTestId("app-source")).toHaveValue(/\n {2}offer:\n {4}key: id\n/);
  await page
    .getByTestId("app-source")
    .fill(app.replace("wanted: { type: yesno, mine: true }", "wanted: { type: yesno, mine: true }\n      url: { type: url }"));
  await page.getByTestId("save-app").click();
  await expect(page.getByText("disk.url added (url)")).toBeVisible();
});

// M35-T1: the designer: an App from a template, shown as types, stages and pages; a problem on its tab and at its line
test("the designer shows an App by its tabs and a problem where it is", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-template").filter({ hasText: "Bills" }).click();
  await expect(page.getByTestId("type-name")).toHaveValue("bill");
  await expect(page.locator(`[data-testid="field-name"][value="amount"]`)).toBeVisible();
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  await page.getByTestId("tab-stages").click();
  await expect(page.getByTestId("stages-tab")).toContainText("Due");
  await expect(page.getByTestId("stages-tab")).toContainText("Paid");
  await page.getByTestId("tab-pages").click();
  await expect(page.getByTestId("pages-tab")).toContainText("list");

  // A money field whose currency is no field: on the Types tab, and at its line in the YAML.
  await page.getByTestId("tab-yaml").click();
  const source = await page.getByTestId("app-source").inputValue();
  await page.getByTestId("app-source").fill(source.replace(/currency: currency/, "currency: nowhere"));
  await expect(page.getByTestId("app-check")).toContainText("1 problem");
  await expect(page.getByTestId("tab-types")).toContainText("1");
  await expect(page.getByTestId("yaml-issues")).toContainText(/line \d+/);
  await page.getByTestId("tab-types").click();
  await expect(page.getByTestId("types-tab")).toContainText('"nowhere" is not a text field of this type');
  await page
    .getByTestId("types-tab")
    .getByRole("button", { name: /^line / })
    .click();
  await expect(page.getByTestId("app-source")).toBeFocused();
});

// Row 54: the Apps by their categories: one group for two spellings, named as the first (by title) writes it; none is
// Other; Storm's own last; a group folded stays so; the designer offers the categories in use
test("the Apps page groups the Apps by category, folds a group and remembers it; the designer offers the categories", async ({ page }) => {
  const category = unique("Shelves");
  const app = (title: string, line: string) => `title: ${title}\n${line}types:\n  book:\n    key: id\n    fields:\n      id: { type: text, required: true }\n`;
  const [first, second, other] = [unique("Alpha books"), unique("Beta books"), unique("Gamma books")];
  const ids: string[] = [];
  for (const source of [app(first, `category: ${category}\n`), app(second, `category: "  ${category.toUpperCase()} "\n`), app(other, "")]) {
    const created = await page.request.post("/api/apps", { data: { source } });
    expect(created.ok()).toBeTruthy();
    ids.push(((await created.json()) as { appId: string }).appId);
  }
  await page.goto("/apps");
  const group = page.locator(`[data-testid="app-group"][data-category="${category}"]`);
  await expect(group.getByTestId("app-card")).toHaveText([new RegExp(first), new RegExp(second)]);
  await expect(page.locator('[data-testid="app-group"][data-category="Other"]').getByTestId("app-card").filter({ hasText: other })).toHaveCount(1);
  await expect(page.getByTestId("app-group").last()).toHaveAttribute("data-category", "Storm's own");

  await group.getByTestId("app-group-toggle").click();
  await expect(group.getByTestId("app-card")).toHaveCount(0);
  await page.reload();
  await expect(group.getByTestId("app-group-toggle")).toHaveAttribute("aria-expanded", "false");
  await group.getByTestId("app-group-toggle").click();
  await expect(group.getByTestId("app-card")).toHaveCount(2);

  await page.goto(`/apps/${ids[2]}/edit`);
  await expect(page.getByTestId("app-category")).toHaveValue("");
  await expect(page.locator(`#app-categories option[value="${category}"]`)).toHaveCount(1);
  for (const id of ids) await page.request.post(`/api/apps/${id}/uninstall`);
});

// M73-T5: none of the user's Apps, only Storm's own (the api's answers narrowed: other tests' Apps are in the database)
test("with only Storm's own Apps, the Apps page and Home say where to start", async ({ page }) => {
  await page.route("**/api/apps", async (route) => {
    const apps = (await (await route.fetch()).json()) as { system: string | null }[];
    await route.fulfill({ json: apps.filter((app) => app.system !== null) });
  });
  await page.route("**/api/apps/menu", async (route) => {
    const items = (await (await route.fetch()).json()) as { opens: string | null }[];
    await route.fulfill({ json: items.filter((item) => item.opens !== null) });
  });
  await page.goto("/apps");
  await expect(page.getByText("No Apps yet. An App groups data types and the pipelines that write, read and watch them.")).toBeVisible();
  await expect(page.getByTestId("app-card").first()).toContainText("Storm's");
  await expect(page.getByTestId("app-card").filter({ hasNotText: "Storm's" })).toHaveCount(0);

  await page.goto("/");
  await expect(page.getByText("No Apps yet.")).toBeVisible();
  await page.getByRole("link", { name: "Install one of the examples" }).click();
  await expect(page).toHaveURL(/\/apps$/);
  // A request still in flight when the test ends would fail in its handler.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

// M73-T5: what waits for a decision, on Home: one, many, none
test("Home says how many proposals wait in the Inbox and opens it; with none, nothing is said", async ({ page }) => {
  const pipeline = await createPipeline(page, REPLIES(unique("Home waits")));
  const run = await startRun(page, pipeline.pipelineId);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/runs/${run.runId}`)).json()) as { status: string }).status, { timeout: 20_000 })
    .toBe("WAITING_FOR_USER");

  await page.goto("/");
  const tile = page.getByTestId("launcher-inbox");
  await expect(tile).toHaveText(/^\d+ proposals wait for your decision in the Inbox$/);
  await tile.click();
  await expect(page).toHaveURL(/\/inbox$/);

  // One only, then none: the api's answer narrowed.
  let shown = 1;
  await page.route("**/api/proposals?status=PENDING_REVIEW", async (route) => {
    const proposals = (await (await route.fetch()).json()) as unknown[];
    await route.fulfill({ json: proposals.slice(0, shown) });
  });
  await page.goto("/");
  await expect(tile).toHaveText("1 proposal waits for your decision in the Inbox");
  shown = 0;
  await page.reload();
  await expect(page.getByTestId("launcher")).toBeVisible();
  await expect(tile).toHaveCount(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
