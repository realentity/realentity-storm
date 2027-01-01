import { exampleYaml } from "@realentity/storm-shared/example-files";
import { checkAppSource, listPageOf, titleFromAcronym, viewPageOf } from "@realentity/storm-shared";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { acronymOf, createPipeline, startRun, unique } from "./support";

/** Type into a designer box and leave it: the designer writes it into the YAML then. */
async function commit(page: Page, testId: string, value: string, nth = 0) {
  const box = page.getByTestId(testId).nth(nth);
  await box.fill(value);
  await box.press("Enter");
}

async function yaml(page: Page): Promise<string> {
  await page.getByTestId("tab-yaml").click();
  const source = await page.getByTestId("app-source").inputValue();
  await page.getByTestId("tab-types").click();
  return source;
}

// M35-T2: an App's types built in the table, without writing YAML
test("the designer builds a type in its table: fields, kinds, key, renames and Undo", async ({ page }) => {
  const name = unique("Disks");
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await commit(page, "app-name", name);
  await page.getByTestId("app-icon").click();
  await page.locator('[data-testid="icon-option"][data-icon="cpu"]').click();

  // The empty App's item becomes disk; its name field becomes id.
  await commit(page, "type-name", "disk");
  await commit(page, "field-name", "id");
  await expect(page.getByTestId("type-key")).toHaveValue("id");

  const add = async (field: string, kind: string) => {
    await page.getByTestId("new-field-name").fill(field);
    await page.getByTestId("new-field-kind").selectOption(kind);
    await page.getByTestId("add-field").click();
    await expect(page.getByTestId("field-name").last()).toHaveValue(field);
  };
  await add("title", "text");
  await add("price", "money");
  await add("currency", "text");
  await add("kind", "enum");
  await add("wanted", "yesno");
  await add("notes", "longtext");

  const row = (field: string) => page.getByTestId("field-row").filter({ has: page.locator(`input[value="${field}"]`) });
  await row("price").getByTestId("field-currency").selectOption("currency");
  await row("kind").getByTestId("field-values").fill("hdd, ssd");
  await row("kind").getByTestId("field-values").press("Enter");
  await row("wanted").getByTestId("field-mine").check();
  await row("title").getByTestId("field-required").check();
  await page.getByTestId("type-title-field").selectOption("title");
  await row("notes").getByTestId("remove-field").click();
  await expect(row("notes")).toHaveCount(0);
  await page.getByTestId("undo").click();
  await expect(row("notes")).toHaveCount(1);
  await row("notes").getByTestId("remove-field").click();

  await expect(page.getByTestId("app-check")).toContainText("No problems");
  expect(await yaml(page)).toBe(`title: ${name}
icon: cpu
types:
  disk:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text, required: true }
      price: { type: money, currency: currency }
      currency: { type: text }
      kind: { type: enum, values: [hdd, ssd] }
      wanted: { type: yesno, mine: true }
`);

  // A money field's currency that is no longer text is a problem on its row, before Save.
  await row("currency").getByTestId("field-kind").selectOption("number");
  await expect(row("price")).toContainText('"currency" is not a text field of this type');
  await expect(page.getByTestId("tab-types")).toContainText("1");
  await page.getByTestId("undo").click();
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  await page.getByTestId("save-app").click();
  // Saved: its own page (the editor shows the name before the save is done).
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name })).toBeVisible();
});

test("the designer leaves the types alone while the YAML has errors", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill("title: Broken\ntypes:\n  item: { key: name\n");
  await page.getByTestId("tab-types").click();
  await expect(page.getByTestId("types-tab")).toContainText("fix them on the YAML tab");
  await expect(page.getByTestId("add-field")).toHaveCount(0);
});

/**
 * Drag on the diagram from one state's box to another's: a move made by the user. Aimed at the boxes themselves: the
 * first state's has "starts here" above it, which would pull the middle of the whole up and off the box. Right after a
 * state is renamed the diagram may still be drawing it anew, its boxes not yet where they were measured: the drag is
 * made again, measured again, until the move is there.
 */
async function drawMove(page: Page, from: string, to: string, nth = 0) {
  const diagram = page.getByTestId("designer-stages").nth(nth);
  const drawn = diagram.locator(`[data-testid="stage-move"][data-from="${from}"][data-to="${to}"]`);
  await expect(async () => {
    const a = await diagram.locator(`[data-testid="stage-box"][data-state="${from}"] > rect`).boundingBox();
    const b = await diagram.locator(`[data-testid="stage-box"][data-state="${to}"] > rect`).boundingBox();
    await page.mouse.move(a!.x + a!.width / 2, a!.y + a!.height / 2);
    await page.mouse.down();
    await page.mouse.move(b!.x + b!.width / 2, b!.y + b!.height / 2, { steps: 5 });
    await page.mouse.up();
    await expect(drawn).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 15_000 });
}

/** A page's field list down to these, by removing the others (their order as they were). */
async function keepOnly(chips: Locator, keep: string[]) {
  for (;;) {
    const fields = await chips.getByTestId("chip").evaluateAll((els) => els.map((el) => el.getAttribute("data-field") ?? ""));
    const extra = fields.find((f) => !keep.includes(f));
    if (!extra) break;
    await chips
      .locator(`[data-testid="chip"][data-field="${extra}"]`)
      .getByRole("button", { name: /^Remove / })
      .click();
    await expect(chips.locator(`[data-testid="chip"][data-field="${extra}"]`)).toHaveCount(0);
  }
  expect(await chips.getByTestId("chip").evaluateAll((els) => els.map((el) => el.getAttribute("data-field")))).toEqual(keep);
}

const move = (page: Page, from: string, to: string) => page.locator(`[data-testid="stage-move"][data-from="${from}"][data-to="${to}"]`);

// M35-T3: stages on the diagram
test("the stages diagram: states, a move drawn, who makes it, a state renamed everywhere", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-stages").click();
  await page.getByTestId("add-stages").click();
  await expect(move(page, "new", "done")).toHaveAttribute("data-by", "me");

  await page.getByTestId("new-state").fill("waiting");
  await page.getByTestId("add-state").click();
  await drawMove(page, "done", "waiting");
  await expect(move(page, "done", "waiting")).toHaveAttribute("data-by", "me");
  await expect(page.getByTestId("selected-move")).toContainText("Done → Waiting");
  await page.getByTestId("move-by-pipeline").check();
  await expect(move(page, "done", "waiting")).toHaveAttribute("data-by", "me,pipeline");
  await page.getByTestId("move-by-me").uncheck();
  await expect(move(page, "done", "waiting")).toHaveAttribute("data-by", "pipeline");

  // The same, from the keyboard.
  await page.getByTestId("move-from").selectOption("waiting");
  await page.getByTestId("move-to").selectOption("new");
  await page.getByTestId("add-move").click();
  await expect(move(page, "waiting", "new")).toHaveAttribute("data-by", "me");
  await page.getByTestId("remove-move").click();
  await expect(move(page, "waiting", "new")).toHaveCount(0);

  await commit(page, "state-name", "open", 0);
  await expect(move(page, "open", "done")).toHaveCount(1);
  await page.getByTestId("state-initial").nth(2).click();
  await expect(page.getByTestId("app-check")).toContainText("No problems");
  const source = await yaml(page);
  expect(source).toContain(`    stages:
      field: status
      initial: waiting
      states: [open, done, waiting]
      moves:
        - { from: open, to: [done] }
        - { from: done, to: [waiting], by: [pipeline] }
    fields:
`);
});

// M35-E1, M37-E1: the Bills App's types, stages and pages made in the designer from empty, without the YAML tab
test("the Bills App made in the designer, as examples/apps/bills.yaml has it", async ({ page }) => {
  const bills = exampleYaml("apps/bills.yaml");
  const name = unique("Bills");
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await commit(page, "app-name", name);
  await page.getByTestId("app-icon").click();
  await page.locator('[data-testid="icon-option"][data-icon="receipt"]').click();
  await commit(page, "app-description", "Bills from email, by month, paid or not");
  // Row 54: the group it is in on the Apps page.
  await commit(page, "app-category", "Money");
  await commit(page, "type-name", "bill");
  await commit(page, "field-name", "bill_key");

  const row = (field: string) => page.getByTestId("field-row").filter({ has: page.locator(`input[value="${field}"]`) });
  // M74-T4b2: a field named as people read it ("Issuer key"), kept by its acronym (issuer_key).
  const add = async (typed: string, field: string, kind: string, label?: string) => {
    await page.getByTestId("new-field-name").fill(typed);
    await expect(page.getByTestId("new-field-key")).toHaveText(`as ${field}`);
    await page.getByTestId("new-field-kind").selectOption(kind);
    await page.getByTestId("add-field").click();
    await expect(row(field)).toHaveCount(1);
    if (label) {
      await row(field).getByLabel(`bill.${field}'s label`).fill(label);
      await row(field).getByLabel(`bill.${field}'s label`).press("Enter");
    }
  };
  await row("bill_key").getByLabel("bill.bill_key's label").fill("Bill");
  await row("bill_key").getByLabel("bill.bill_key's label").press("Enter");
  await add("Issuer", "issuer", "text");
  await add("Issuer key", "issuer_key", "text");
  await add("amount", "amount", "money");
  await add("Currency", "currency", "text");
  await add("Due date", "due_date", "date", "Due");
  await add("Month", "month", "date");
  await add("Period", "period", "text");
  await add("Reference", "reference", "text");
  await add("From", "from", "email");
  await add("Subject", "subject", "text");
  await add("Message id", "message_id", "text");
  await row("issuer").getByTestId("field-required").check();
  await row("amount").getByTestId("field-required").check();
  await row("amount").getByTestId("field-currency").selectOption("currency");
  await page.getByTestId("type-title-field").selectOption("issuer");

  await page.getByTestId("tab-stages").click();
  await page.getByTestId("add-stages").click();
  await commit(page, "state-name", "due", 0);
  await commit(page, "state-name", "paid", 1);
  await drawMove(page, "paid", "due");
  await expect(move(page, "paid", "due")).toHaveAttribute("data-by", "me");
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  // M37-T1: its pages, from their defaults.
  await page.getByTestId("tab-pages").click();
  const list = page.getByTestId("type-pages").filter({ hasText: "Bill" }).getByTestId("page-list");
  await expect(list.getByTestId("page-is-default")).toBeVisible();
  await commit(page, "page-menu-label", "Bills");
  await expect(list.getByTestId("page-default")).toBeVisible();
  await list.getByLabel("Bill's icon on its tab").selectOption("receipt");
  const columns = list.getByTestId("page-columns");
  await keepOnly(columns, ["issuer", "amount", "due_date"]);
  for (const field of ["reference", "status"]) await columns.getByTestId("page-columns-add").selectOption(field);
  await list.getByTestId("page-due-field").selectOption("due_date");
  await list.getByTestId("page-due-unless").selectOption("status=paid");
  await list.getByTestId("page-sort").selectOption("due_date");
  await list.getByTestId("page-sort-order").selectOption("asc");
  await list.getByTestId("page-group").selectOption("month");
  await list.getByTestId("page-group-period").selectOption("month");
  await list.getByTestId("page-totals").locator('[data-field="amount"]').check();
  await list.getByTestId("when-total-when").selectOption("status=due");
  await list.getByTestId("when-total-label").fill("Unpaid");
  await list.getByTestId("when-total-add").click();
  await expect(list.getByTestId("when-total")).toContainText("Unpaid");
  await list.getByTestId("page-moves").check();

  const view = page.getByTestId("type-pages").filter({ hasText: "Bill" }).getByTestId("page-view");
  await view.getByTestId("add-section").click();
  await keepOnly(view.getByTestId("page-section-fields").first(), ["issuer", "amount", "due_date", "period", "reference"]);
  await view.getByTestId("add-section").click();
  await commit(page, "page-section-title", "Email", 1);
  const email = view.getByTestId("page-section-fields").nth(1);
  for (const field of ["from", "subject"]) await email.getByTestId("page-section-fields-add").selectOption(field);
  await keepOnly(email, ["from", "subject"]);
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  const made = checkAppSource(await yaml(page));
  const template = checkAppSource(bills);
  expect(made.errors).toEqual([]);
  expect(made.definition!.types).toEqual(template.definition!.types);
  expect(made.definition!.icon).toBe("receipt");
  expect(made.definition!.category).toBe(template.definition!.category ?? "a category in bills.yaml");
  expect(listPageOf(made.definition!, "bill")).toEqual(listPageOf(template.definition!, "bill"));
  expect(viewPageOf(made.definition!, "bill")).toEqual(viewPageOf(template.definition!, "bill"));

  await page.getByTestId("save-app").click();
  // Saved: its own page (the editor shows the name before the save is done).
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { name })).toBeVisible();
});

// M35-T4: a type from a pasted sample, its fields kept or left out, into a new type and into one that is there
test("a type from a pasted sample: rows kept, renamed, into a new type and an existing one", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  const sample = JSON.stringify({
    results: [
      { id: "a1", name: "WD Purple 8TB", price: 399, currency: "BGN", tracking: "x1" },
      { id: "a2", name: "Seagate SkyHawk 8TB", price: 419.5, currency: "BGN", tracking: "x2" },
    ],
  });
  await page.getByTestId("draft-sample").fill(sample);
  await page.getByTestId("draft-sample-go").click();
  const draftRow = (field: string) => page.getByTestId("draft-row").filter({ has: page.locator(`input[value="${field}"]`) });
  await expect(draftRow("price").getByTestId("draft-kind")).toContainText("money");
  await expect(draftRow("name")).toContainText("WD Purple 8TB");
  await draftRow("tracking").getByTestId("draft-keep").uncheck();
  await draftRow("name").getByLabel("Name for name").fill("title");
  await page.getByTestId("draft-type-name").fill("Disk");
  await expect(page.getByTestId("draft-type-key")).toHaveText("as disk");
  await page.getByTestId("add-type").click();
  await expect(page.getByTestId("type-name").last()).toHaveValue("disk");
  await expect(page.getByTestId("app-check")).toContainText("No problems");
  const source = await yaml(page);
  expect(source).toContain("  disk:\n    key: id\n");
  expect(source).toContain("      title: { type: text, required: true }\n");
  expect(source).toContain("      price: { type: money, required: true, currency: currency }\n");
  expect(source).not.toContain("tracking");

  // The same sample into Item: only what it doesn't have.
  await page.getByTestId("draft-sample-go").click();
  await page.getByTestId("draft-into").selectOption("item");
  await page.getByTestId("add-type").click();
  expect(await yaml(page)).toContain("      name: { type: text, required: true }\n      id: { type: text, required: true }\n");
});

// M35-T5: an App with its pipeline imported from a file, checked first; exported back
test("imports an App with its pipeline from a YAML file, and exports it back", async ({ page }) => {
  const name = unique("Shelf");
  const app = `# books on the shelf
title: ${name}
icon: book
types:
  book:
    key: isbn
    fields:
      isbn: { type: text, required: true }
      title: { type: text }
`;
  const pipeline = (pipelineName: string) => `title: ${pipelineName}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: book
      items:
        - { isbn: "978-0", title: Dune }
`;
  const pipelineName = unique("Shelf books");
  await page.goto("/apps");
  await page.getByTestId("import-yaml").click();

  // A broken one first: said on its line, nothing to import.
  await page.getByTestId("import-text").fill(`${app}---\n${pipeline(pipelineName).replace("type: book", "type: novel")}`);
  await expect(page.getByTestId("import-check")).toContainText("novel");
  await expect(page.getByTestId("import-check")).toContainText("Line 11:");
  await expect(page.getByTestId("import-save")).toBeDisabled();

  await page
    .getByTestId("import-file")
    .setInputFiles({ name: "shelf.yaml", mimeType: "application/yaml", buffer: Buffer.from(`${app}---\n${pipeline(pipelineName)}`) });
  await expect(page.getByTestId("import-item")).toHaveCount(2);
  await expect(page.getByTestId("import-item").first()).toContainText("new");
  await page.getByTestId("import-save").click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await expect(page.getByRole("link", { name: pipelineName })).toBeVisible();

  const download = page.waitForEvent("download");
  await page.getByTestId("export-yaml").click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^shelf-.*\.yaml$/);
  const text = readFileSync(await file.path(), "utf8");
  expect(text).toContain(`app:\n  title: ${name}\n  acronym: ${acronymOf(name)}\n`);
  // M74-T2c3: under its own title.
  expect(text).toContain(`title: ${pipelineName}`);
  expect(text).not.toContain("fullTitle");

  // Imported again: the same, nothing to do.
  await page.goto("/pipelines");
  await page.getByTestId("import-yaml").click();
  await page.getByTestId("import-text").fill(text);
  await expect(page.getByTestId("import-check")).toContainText("Everything in it is as you have it already");
  await expect(page.getByTestId("import-save")).toBeDisabled();

  // As a copy: the App under a free title, its pipeline with it under its own (M74-T2c3: titles may repeat), new.
  await page.getByTestId("import-mode-copy").check();
  await expect(page.getByTestId("import-item").first()).toContainText(`${name} 2`);
  await expect(page.getByTestId("import-item").last()).toContainText(pipelineName);
  await expect(page.getByTestId("import-item").last()).toContainText("new");
  // M74-T3: the copy's acronym proposed, free; one taken is refused; another chosen is the copy's.
  await expect(page.getByTestId("import-acronym")).toHaveValue(`${acronymOf(name)}_2`);
  await page.getByTestId("import-acronym").fill(acronymOf(name));
  await expect(page.getByTestId("import-item").first()).toContainText("is taken");
  await expect(page.getByTestId("import-save")).toBeDisabled();
  await page.getByTestId("import-acronym").fill(`${acronymOf(name)}_copy`);
  await expect(page.getByTestId("import-item").first()).not.toContainText("is taken");
  await page.getByTestId("import-save").click();
  await expect(page.getByRole("heading", { name: `${name} 2` })).toBeVisible();
  const copy = (await (await page.request.get(`/api${new URL(page.url()).pathname}`)).json()) as { acronym: string };
  expect(copy.acronym).toBe(`${acronymOf(name)}_copy`);
  await expect(page.getByRole("link", { name: pipelineName })).toBeVisible();
});

// M37-E2: the preview is the page saved: what is dragged and clicked on it is on the App's list after Save
test("the page's preview, with its entities: a column dragged, a sort and a group clicked, as saved", async ({ page }) => {
  const name = unique("Drives");
  const app = `title: ${name}
types:
  drive:
    key: id
    titleField: name
    fields:
      id: { type: text, required: true }
      name: { type: text, required: true }
      brand: { type: enum, values: [WD, Seagate] }
      size: { type: number }
`;
  // Before it has any: made-up ones.
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(app);
  await page.getByTestId("tab-pages").click();
  await expect(page.getByTestId("preview-sample")).toBeVisible();
  await page.getByTestId("save-app").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appId = page.url().split("/apps/")[1];

  const pipeline = await createPipeline(
    page,
    `title: ${unique("Drives in")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: drive
      items:
        - { id: a, name: Purple, brand: WD, size: 8 }
        - { id: b, name: SkyHawk, brand: Seagate, size: 12 }
        - { id: c, name: Red, brand: WD, size: 4 }
`,
  );
  const run = await startRun(page, pipeline.pipelineId);
  await page.goto(`/runs/${run.runId}`);
  await expect(page.getByText("DONE").first()).toBeVisible({ timeout: 20_000 });

  await page.goto(`/apps/${appId}/edit`);
  await page.getByTestId("tab-pages").click();
  const preview = page.getByTestId("page-preview");
  await expect(preview.getByTestId("entity-row")).toHaveCount(3);
  const heading = (field: string) => preview.locator(`[data-testid="list-heading"][data-field="${field}"]`);
  const headings = () => preview.getByTestId("list-heading").evaluateAll((els) => els.map((el) => el.getAttribute("data-field")));

  // By default: its title, its required fields, the rest that fit. size dragged before name; sorted by it (a number: highest first); in groups by brand.
  await heading("size").dragTo(heading("name"));
  await expect.poll(headings).toEqual(["size", "name", "id", "brand"]);
  await heading("size").getByTestId("heading-sort").click();
  await expect(preview.getByTestId("entity-row").first()).toContainText("SkyHawk");
  await heading("brand").getByTestId("heading-group").click();
  await expect(preview.getByTestId("entity-group")).toHaveCount(2);
  await expect(preview.getByTestId("entity-group").first()).toContainText("WD");
  await page.getByTestId("tab-yaml").click();
  const source = await page.getByTestId("app-source").inputValue();
  expect(source).toContain("pages:\n  - list: drive\n    columns: [size, name, id, brand]\n    sort: -size\n    group: { by: brand }\n");

  await page.getByTestId("save-app").click();
  await page.waitForURL(`/apps/${appId}`);
  await page.goto(`/a/${appId}/drive`);
  await expect(page.getByTestId("entity-row")).toHaveCount(3);
  expect(await page.locator("thead th").allTextContents()).toEqual(["Size", "Name", "Id", "Brand", ""]);
  await expect(page.getByTestId("entity-group").first()).toContainText("WD");
  await expect(page.getByTestId("entity-row").first()).toContainText("Purple");
  await expect(page.getByTestId("entity-row").last()).toContainText("SkyHawk");
});

// M37-E3: the map of Tables shows Table growth writing Table, Count now starting it
test("the App's map: what starts its pipelines, what they write, its pages' buttons", async ({ page }) => {
  const appName = unique("Tables");
  const pipelineName = unique("Table growth");
  const app = exampleYaml("apps/tables.yaml")
    .replace("title: Tables\nacronym: tables\n", `title: ${appName}\nacronym: ${acronymOf(appName)}\n`);
  const pipeline = exampleYaml("table_growth.yaml")
    .replace("title: Growth", `title: ${pipelineName}`)
    .replace("app: tables", `app: ${acronymOf(appName)}`);
  const saved = await page.request.post("/api/bundles", { data: { text: `${app}---\n${pipeline}` } });
  expect(saved.ok(), await saved.text()).toBe(true);

  await page.goto("/apps");
  await page.getByTestId("app-card").filter({ hasText: appName }).click();
  const map = page.getByTestId("app-map");
  const node = (label: string) => map.getByTestId("map-node").filter({ hasText: label });
  await expect(node(pipelineName)).toBeVisible();
  await expect(node("on a schedule: 0 * * * *")).toBeVisible();
  const edge = (kind: string) => map.locator(`[data-testid="map-edge"][data-kind="${kind}"]`);
  await expect(edge("writes")).toHaveAttribute("data-to", "type:table");
  await expect(map.locator('[data-testid="map-edge"][data-from="list:table"][data-kind="starts"]')).toContainText("Count now");
  await expect(edge("shows")).toHaveCount(2);

  // A box opens what it is.
  await node(pipelineName).click();
  await expect(page).toHaveURL(/\/pipelines\/[0-9a-f-]{36}$/);
});

// M38-E1: the Bills and Job Search stage diagrams: every state readable, none on another; a move picked in its own card
for (const template of ["Bills", "Job Search"]) {
  test(`the ${template} stage diagram: no state on another, every label in its box, a picked move in a card`, async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.goto("/apps/new");
    await page.getByTestId("start-template").filter({ hasText: template }).first().click();
    await page.getByTestId("tab-stages").click();
    const diagram = page.getByTestId("stages-diagram").first();
    const area = (await diagram.boundingBox())!;
    const boxes = await diagram.getByTestId("stage-box").evaluateAll((els) =>
      els.map((el) => {
        const r = el.querySelector("rect")!.getBoundingClientRect();
        const t = el.querySelector("text")!.getBoundingClientRect();
        return { state: el.getAttribute("data-state"), x: r.x, y: r.y, w: r.width, h: r.height, tw: t.width, th: t.height };
      }),
    );
    expect(boxes.length).toBeGreaterThan(1);
    for (const [i, a] of boxes.entries()) {
      // Readable: no smaller than 85% of its size, its name inside it.
      expect(a.h).toBeGreaterThan(40 * 0.85 - 1);
      expect(a.tw).toBeLessThan(a.w);
      for (const b of boxes.slice(i + 1)) {
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart, `${a.state} and ${b.state} overlap`).toBe(true);
      }
    }
    // Every arrow ends inside the drawing.
    const ends = await diagram
      .getByTestId("stage-move")
      .evaluateAll((els) => els.map((el) => el.querySelector("path")!.getBoundingClientRect()));
    for (const r of ends) expect(r.bottom).toBeLessThanOrEqual(area.y + area.height + 1);

    // A move picked: highlighted, in a card titled by it, which closes.
    const first = diagram.getByTestId("stage-move").first();
    const [from, to] = [await first.getAttribute("data-from"), await first.getAttribute("data-to")];
    await page.getByTestId("move-from").first().selectOption(from);
    await page.getByTestId("move-to").first().selectOption(to);
    await page.getByTestId("add-move").first().click();
    await expect(page.getByTestId("selected-move")).toContainText(`Move: ${titleFromAcronym(from!)} → ${titleFromAcronym(to!)}`);
    await page.getByTestId("picked-close").click();
    await expect(page.getByTestId("selected-move")).toHaveCount(0);
    // A state clicked: its own card.
    await diagram.locator(`[data-testid="stage-box"][data-state="${from}"]`).click();
    await expect(page.getByTestId("selected-state")).toContainText(`State: ${titleFromAcronym(from!)}`);
  });
}

/** The controls in `scope` that say nothing of what they are for: no tooltip, no labelled row with an info icon. */
async function unexplained(scope: Locator): Promise<string[]> {
  return scope.locator("input, select, textarea").evaluateAll((els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .filter((el) => !el.getAttribute("title")?.trim() && !el.closest("[data-help]"))
      .map((el) => el.getAttribute("aria-label") ?? el.getAttribute("data-testid") ?? el.outerHTML.slice(0, 80)),
  );
}

// M65-T6: a list field's options on the Types tab; a page's chips, controls and sources on the Pages tab, as saved
test("the designer sets a list of text's options, and a list page's filters, each drawn by its field's control", async ({ page }) => {
  const name = unique("Jottings");
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(`title: ${name}
types:
  memo:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tags: { type: list }
      kind: { type: enum, values: [idea, note] }
      due: { type: date }
`);
  await page.getByTestId("tab-types").click();
  const row = page.getByTestId("field-row").filter({ has: page.locator('input[value="tags"]') });
  await row.getByTestId("field-list-of").selectOption("text");
  await expect(row.getByTestId("field-unique")).toBeChecked();
  await row.getByTestId("field-case-sensitive").check();
  expect(await yaml(page)).toContain("tags: { type: list, of: text, caseSensitive: true }");
  await row.getByTestId("field-case-sensitive").uncheck();
  expect(await yaml(page)).toContain("tags: { type: list, of: text }");

  await page.getByTestId("tab-pages").click();
  const list = page.locator('[data-testid="type-pages"][data-type="memo"]').getByTestId("page-list");
  await list.getByTestId("page-columns-add").selectOption("tags");
  // M76: a filter is a field; how it is drawn is its field's control (picked on its row in Types).
  for (const field of ["tags", "due", "kind"]) await list.getByTestId("page-filters").locator(`[data-field="${field}"]`).check();
  expect(await unexplained(page.getByTestId("pages-tab"))).toEqual([]);

  const source = (await yaml(page)).replace("      due: { type: date }", "      due: { type: date, control: calendar }").replace(
    "      kind: { type: enum, values: [idea, note] }",
    "      kind: { type: enum, values: [idea, note], control: buttons }",
  );
  expect(source).toContain("    columns: [title, id, kind, due, tags]\n");
  expect(source).toContain("    filters: [tags, kind, due]\n");
  expect(checkAppSource(source).errors).toEqual([]);
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(source);

  await page.getByTestId("save-app").click();
  await page.waitForURL(/\/apps\/[0-9a-f-]{36}$/);
  const appId = page.url().split("/apps/")[1];
  await page.goto(`/a/${appId}/memo`);
  await expect(page.getByTestId("filter-tags")).toBeVisible();
  await expect(page.getByTestId("filter-due").getByTestId("calendar-month")).toBeVisible();
  await expect(page.getByTestId("filter-kind").getByRole("button", { name: "idea" })).toBeVisible();
});

// M38-E2: every control of the designer and the cards says what it is for
test("every control of the App designer and the step cards has its help", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-template").filter({ hasText: "Bills" }).click();
  expect(await unexplained(page.getByTestId("app-properties"))).toEqual([]);
  for (const tab of ["types", "stages", "pages"]) {
    await page.getByTestId(`tab-${tab}`).click();
    expect(await unexplained(page.getByTestId(`${tab}-tab`)), tab).toEqual([]);
  }
  // Mine says what it does, by the switch and in the table's heading.
  await page.getByTestId("tab-types").click();
  await expect(page.getByTestId("type-mine")).toHaveAttribute("title", /pipelines only read/);
  await expect(page.getByTestId("types-tab").locator("th").filter({ hasText: "Mine" }).getByTestId("help")).toHaveAttribute("title", /never write/);
  // The icon is picked by how it looks.
  await page.getByTestId("app-icon").click();
  await expect(page.getByTestId("icon-option")).not.toHaveCount(0);
  await page.locator('[data-testid="icon-option"][data-icon="chart"]').click();
  await expect(page.getByTestId("app-icon")).toContainText("chart");

  await page.goto("/pipelines/new");
  await page.getByTestId("pipeline-tab-yaml").click();
  await page.getByTestId("pipeline-source").fill(
    exampleYaml("table_growth.yaml").replace(/^app: .*\n/m, ""),
  );
  await page.getByTestId("pipeline-tab-cards").click();
  for (const more of await page.getByTestId("more-inputs").all()) await more.click();
  expect(await unexplained(page.getByTestId("step-cards"))).toEqual([]);
});

// M38-T4: a start for the first time: what an App is, what each tab holds, what to do on an empty one
test("a first App and pipeline say where to start and what each tab holds", async ({ page }) => {
  await page.goto("/apps/new");
  await expect(page.getByTestId("start-intro")).toContainText("Types");
  await page.getByTestId("start-empty").click();
  for (const [tab, holds] of [
    ["types", "What the App keeps"],
    ["stages", "Where each entity is"],
    ["pages", "How the entities are shown"],
    ["yaml", "as it is saved"],
  ] as const) {
    await page.getByTestId(`tab-${tab}`).click();
    await expect(page.getByTestId("tab-intro")).toContainText(holds);
    await expect(page.getByTestId("tab-intro")).toContainText("The tabs and the YAML are the same App");
  }
  // No types left: one button for the first.
  await page.getByTestId("tab-types").click();
  page.once("dialog", (d) => void d.accept());
  await page.getByTestId("remove-type").click();
  await expect(page.getByTestId("no-types")).toBeVisible();
  await page.getByTestId("add-first-type").click();
  await expect(page.getByTestId("type-name")).toHaveValue("item");

  await page.goto("/pipelines/new");
  await page.getByTestId("pipeline-tab-yaml").click();
  await page.getByTestId("pipeline-source").fill("title: Empty\nsteps: []\n");
  await page.getByTestId("pipeline-tab-cards").click();
  await expect(page.getByTestId("no-steps")).toContainText("No steps yet");
  await expect(page.getByTestId("tab-intro")).toContainText("same pipeline");
});

// M72-T7e: a save never changes data: one that the data doesn't allow says why, and changes nothing
const SHELF = (name: string, fields: string, states = "[new, read, done]") => `title: ${name}
types:
  book:
    key: id
    mine: true
    stages:
      field: status
      initial: new
      states: ${states}
      moves:
        - { from: new, to: [done] }
    fields:
      id: { type: text, required: true }
${fields}`;
const TEXT = (...names: string[]) => names.map((n) => `      ${n}: { type: text }\n`).join("");

async function shelf(page: Page, name: string) {
  const created = await page.request.post("/api/apps", { data: { source: SHELF(name, TEXT("author", "place")) } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  const added = await page.request.post(`/api/apps/${appId}/pages/book`, { data: { values: { id: "Dune", author: "Herbert", place: "Attic" } } });
  expect(added.status(), await added.text()).toBe(201);
  const book = async () => ((await (await page.request.get(`/api/apps/${appId}/pages/book/Dune`)).json()) as { row: { value: Record<string, unknown> } }).row.value;
  return { appId, book };
}

test("the designer says what the saved data doesn't allow, before Save and when it refuses; the rest can be saved", async ({ page }) => {
  const name = unique("Shelf");
  const { appId, book } = await shelf(page, name);
  const before = await book();
  const version = async () => ((await (await page.request.get(`/api/apps/${appId}`)).json()) as { version: number }).version;
  await page.goto(`/apps/${appId}/edit`);
  await page.getByTestId("tab-yaml").click();
  // Renamed, and the stage its book is in gone.
  await page.getByTestId("app-source").fill(SHELF(name, TEXT("writer", "place"), "[read, done]").replace("initial: new", "initial: read").replace("from: new", "from: read"));
  const issues = page.getByTestId("app-data-issues").getByRole("listitem");
  const reasons = ["book.author can't be removed: 1 item has a value", "book stage new can't be removed: 1 item is in it"];
  await expect(issues).toHaveText(reasons);
  await expect(page.getByTestId("app-check")).toContainText("2 problems");
  await page.getByTestId("save-app").click();
  const refusal = page.getByRole("alert").filter({ hasText: `The data saved in "${name}" doesn't allow this change` });
  await expect(refusal.getByRole("listitem")).toHaveText(reasons);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect([await version(), await book()]).toEqual([1, before]);

  // A new field beside it, and another name on the page, are allowed.
  await page.getByTestId("app-source").fill(SHELF(name, `      author: { type: text, label: Written by }\n${TEXT("place", "writer")}`));
  await expect(page.getByTestId("app-changes")).toContainText("book.writer added");
  await expect(page.getByTestId("app-data-issues")).toHaveCount(0);
  await page.getByTestId("save-app").click();
  await expect(page).toHaveURL(new RegExp(`/apps/${appId}$`));
  expect([await version(), await book()]).toEqual([2, before]);
});

test("an import the saved data doesn't allow can't update the App; it can be installed as a copy", async ({ page }) => {
  const name = unique("Shelf");
  const { appId, book } = await shelf(page, name);
  const before = await book();
  await page.goto("/apps");
  await page.getByTestId("import-yaml").click();
  await page.getByTestId("import-text").fill(SHELF(name, TEXT("writer", "place")));
  await page.getByTestId("import-mode-update").check();
  const dialog = page.getByRole("dialog");
  const reason = dialog.getByText("can't be removed: 1 item has a value");
  await expect(reason).toBeVisible();
  await expect(page.getByTestId("import-save")).toBeDisabled();
  await page.getByTestId("import-mode-copy").check();
  await expect(reason).toHaveCount(0);
  await page.getByTestId("import-save").click();
  await expect(page).toHaveURL(/\/apps\/[0-9a-f-]{36}$/);
  expect(page.url()).not.toContain(appId);
  expect(await book()).toEqual(before);
});

// M74-T4b2: a new type, field and state named as people read them: kept by their acronyms, the words kept as titles
test("the designer names a new type, field and state by acronym, keeping the words typed as their titles", async ({ page }) => {
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await commit(page, "app-name", unique("Reading"));

  // A type: shown as the acronym it gets before it is added; a taken one is refused.
  await page.getByTestId("new-type-name").fill("Item");
  await expect(page.getByTestId("new-type-key")).toHaveText("item is taken");
  await expect(page.getByTestId("add-type-row")).toBeDisabled();
  await page.getByTestId("new-type-name").fill("Reading list (2026)");
  await expect(page.getByTestId("new-type-key")).toHaveText("as reading_list_2026");
  await page.getByTestId("add-type-row").click();
  const type = page.locator('[data-testid="designer-type"][data-type-name="reading_list_2026"]');
  await expect(type.getByTestId("type-name")).toHaveValue("reading_list_2026");
  await expect(type.getByTestId("type-title")).toHaveValue("Reading list (2026)");

  // A field: its acronym, the words as its label; one typed as a key in another way, only its acronym.
  await type.getByTestId("new-field-name").fill("Due Date");
  await expect(type.getByTestId("new-field-key")).toHaveText("as due_date");
  await type.getByTestId("add-field").click();
  await type.getByTestId("new-field-name").fill("pageCount");
  await type.getByTestId("new-field-name").press("Enter");
  await expect(type.locator('[data-testid="field-name"][value="due_date"]')).toHaveCount(1);
  await expect(type.locator('[data-testid="field-name"][value="page_count"]')).toHaveCount(1);
  await expect(type.getByLabel("reading_list_2026.due_date's label")).toHaveValue("Due Date");
  await expect(type.getByLabel("reading_list_2026.page_count's label")).toHaveValue("");

  // A state: its acronym; what people read, its title.
  await page.getByTestId("tab-stages").click();
  const stages = page.getByTestId("designer-stages");
  await page.getByTestId("add-stages").last().click();
  await stages.getByTestId("new-state").fill("Being read");
  await expect(stages.getByTestId("new-state-key")).toHaveText("as being_read");
  await stages.getByTestId("add-state").click();
  await expect(stages.locator('[data-testid="stage-box"][data-state="being_read"]')).toContainText("Being read");
  await stages.getByTestId("new-state").fill("Read twice!");
  await stages.getByTestId("add-state").click();
  await expect(stages.locator('[data-testid="stage-box"][data-state="read_twice"]')).toContainText("Read twice!");
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  const source = await yaml(page);
  const made = checkAppSource(source);
  expect(made.errors).toEqual([]);
  const reading = made.definition!.types.reading_list_2026;
  expect(reading.title).toBe("Reading list (2026)");
  expect(reading.fields.due_date.label).toBe("Due Date");
  expect(reading.fields.page_count.label).toBeUndefined();
  expect(reading.stages!.states).toEqual(expect.arrayContaining(["being_read", "read_twice"]));
  expect(reading.stages!.titles).toEqual({ read_twice: "Read twice!" });
  expect(made.definition!.types.item.title).toBeUndefined();
});

// M74-T4b2: a state is shown by its title on an entity's page and its list; what is sent and kept, its acronym
test("an entity's stage shown by its title, moved by its acronym", async ({ page }) => {
  const source = `title: ${unique("Reading")}
types:
  book:
    key: title
    mine: true
    stages:
      field: status
      initial: to_read
      states: [to_read, in_review, done]
      titles: { in_review: Being read }
      moves:
        - { from: to_read, to: [in_review] }
        - { from: in_review, to: [done] }
    fields:
      title: { type: text, required: true }
pages:
  - list: book
    moves: true
`;
  const created = await page.request.post("/api/apps", { data: { source } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  expect((await page.request.post(`/api/apps/${appId}/pages/book`, { data: { values: { title: "Dune" } } })).status()).toBe(201);
  const stageOf = async () => ((await (await page.request.get(`/api/apps/${appId}/pages/book/Dune`)).json()) as { stage: { value: string } }).stage.value;

  await page.goto(`/a/${appId}/book`);
  await expect(page.getByRole("button", { name: "New Book" })).toBeVisible();
  const row = page.getByTestId("entity-row").first();
  await expect(row.getByTestId("row-move")).toHaveAttribute("data-state", "in_review");

  await page.goto(`/a/${appId}/book/Dune`);
  await expect(page.getByTestId("stage-value")).toHaveText("To read");
  await expect(page.getByTestId("stage-move")).toHaveText(["Being read"]);
  await page.getByTestId("stage-move").click();
  await expect(page.getByTestId("stage-value")).toHaveText("Being read");
  expect(await stageOf()).toBe("in_review");
  await expect(page.getByTestId("stage-move")).toHaveText(["Done"]);
  await page.getByTestId("stage-move").click();
  await expect(page.getByTestId("stage-value")).toHaveText("Done");
  expect(await stageOf()).toBe("done");
  // When it reached each state: by their titles.
  await expect(page.locator("dt").filter({ hasText: "Being read" })).toHaveCount(1);
  await expect(page.locator("dt").filter({ hasText: "To read" })).toHaveCount(1);
});

// M74-T4c: a saved type, field or state is renamed by its title; its acronym never changes. One not saved yet can still
// take another acronym.
test("a saved type, field and state are renamed by their titles, their acronyms kept; an unsaved field's acronym can still change", async ({ page }) => {
  const source = `title: ${unique("Shelf")}
types:
  book:
    key: title
    mine: true
    stages:
      field: status
      initial: to_read
      states: [to_read, done]
      moves:
        - { from: to_read, to: [done] }
    fields:
      title: { type: text, required: true }
      page_count: { type: number }
pages:
  - list: book
    moves: true
`;
  const created = await page.request.post("/api/apps", { data: { source } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  expect((await page.request.post(`/api/apps/${appId}/pages/book`, { data: { values: { title: "Dune", page_count: 412 } } })).status()).toBe(201);

  await page.goto(`/apps/${appId}/edit`);
  const type = page.locator('[data-testid="designer-type"][data-type-name="book"]');
  // Saved: the acronyms are shown, not edited.
  await expect(type.getByTestId("type-name")).toHaveValue("book");
  await expect(type.getByTestId("type-name")).toBeDisabled();
  await expect(type.locator('[data-testid="field-name"][value="page_count"]')).toBeDisabled();
  await expect(type.locator('[data-testid="field-name"][value="title"]')).toBeDisabled();
  // Renamed by their titles.
  await type.getByTestId("type-title").fill("Novel");
  await type.getByTestId("type-title").press("Enter");
  await type.getByLabel("book.page_count's label").fill("Pages");
  await type.getByLabel("book.page_count's label").press("Enter");
  // A title the same as the one made from the acronym is none.
  await type.getByLabel("book.title's label").fill("Title");
  await type.getByLabel("book.title's label").press("Enter");
  // A field added since the save: its acronym can still change, and once changed it is that one.
  await type.getByTestId("new-field-name").fill("Rating");
  await type.getByTestId("add-field").click();
  const rating = type.getByTestId("field-name").last();
  await expect(rating).toHaveValue("rating");
  await expect(rating).toBeEnabled();
  await rating.fill("stars");
  await rating.press("Enter");
  await expect(type.locator('[data-testid="field-name"][value="stars"]')).toBeEnabled();
  await expect(type.locator('[data-testid="field-name"][value="rating"]')).toHaveCount(0);

  // A saved state: by its title too; a new one's acronym can still change.
  await page.getByTestId("tab-stages").click();
  const stages = page.getByTestId("designer-stages");
  const state = (acronym: string) => stages.getByTestId("state").filter({ has: page.locator(`[data-testid="state-name"][value="${acronym}"]`) });
  await expect(state("to_read").getByTestId("state-name")).toBeDisabled();
  await state("to_read").getByTestId("state-title").fill("On the pile");
  await state("to_read").getByTestId("state-title").press("Enter");
  await stages.getByTestId("new-state").fill("Lent");
  await stages.getByTestId("add-state").click();
  await expect(state("lent").getByTestId("state-name")).toBeEnabled();
  await expect(page.getByTestId("app-check")).toContainText("No problems");

  const written = checkAppSource(await yaml(page));
  expect(written.errors).toEqual([]);
  const book = written.definition!.types.book;
  expect(Object.keys(book.fields)).toEqual(expect.arrayContaining(["title", "page_count", "stars", "status"]));
  expect([book.title, book.fields.page_count.label, book.fields.title.label, book.stages!.titles]).toEqual(["Novel", "Pages", undefined, { to_read: "On the pile" }]);

  await page.getByTestId("save-app").click();
  await page.waitForURL(`/apps/${appId}`);
  // Its entity is still there, under the same keys, shown by the new titles.
  await page.goto(`/a/${appId}/book`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await expect(page.getByTestId("entity-row")).toContainText("412");
  await expect(page.locator("thead th").filter({ hasText: "Pages" })).toHaveCount(1);
  await expect(page.getByTestId("add-entity")).toHaveText("New Novel");
  await page.goto(`/a/${appId}/book/Dune`);
  await expect(page.getByTestId("stage-value")).toHaveText("On the pile");
  const kept = (await (await page.request.get(`/api/apps/${appId}/pages/book/Dune`)).json()) as { stage: { value: string } };
  expect(kept.stage.value).toBe("to_read");
});

// M74-T4c: a type's own title and its states' titles where a list shows them: New, the row's moves, the stage column and filter
test("a list shows a type's and its states' own titles: New, the row's moves, the stage column and its filter", async ({ page }) => {
  const source = `title: ${unique("Tasks")}
types:
  task:
    title: Chore
    key: title
    mine: true
    stages:
      field: status
      initial: to_do
      states: [to_do, in_progress, done]
      titles: { to_do: Waiting, in_progress: Under way }
      moves:
        - { from: to_do, to: [in_progress] }
        - { from: in_progress, to: [done] }
    fields:
      title: { type: text, required: true }
pages:
  - list: task
    columns: [title, status]
    filters: [status]
    moves: true
`;
  const created = await page.request.post("/api/apps", { data: { source } });
  expect(created.status(), await created.text()).toBe(201);
  const { appId } = (await created.json()) as { appId: string };
  expect((await page.request.post(`/api/apps/${appId}/pages/task`, { data: { values: { title: "Sweep" } } })).status()).toBe(201);

  await page.goto(`/a/${appId}/task`);
  await expect(page.getByTestId("add-entity")).toHaveText("New Chore");
  const row = page.getByTestId("entity-row").first();
  await expect(row).toContainText("Waiting");
  await expect(row.getByTestId("row-move")).toHaveText("Under way");
  await expect(row.getByTestId("row-move")).toHaveAttribute("data-state", "in_progress");
  // The filter offers the states by their titles; picked, it filters by the acronym.
  await expect(page.getByLabel("Status", { exact: true }).locator("option")).toHaveText(["Status: all", "Status: Waiting", "Status: Under way", "Status: Done"]);
  await row.getByTestId("row-move").click();
  await expect(page.getByTestId("entity-row").first()).toContainText("Under way");
  await expect(page.getByTestId("entity-row").first().getByTestId("row-move")).toHaveText("Done");
  const kept = (await (await page.request.get(`/api/apps/${appId}/pages/task/Sweep`)).json()) as { stage: { value: string } };
  expect(kept.stage.value).toBe("in_progress");
  await page.goto(`/a/${appId}/task/Sweep`);
  await page.getByRole("button", { name: /^Delete/ }).click();
  await expect(page.getByRole("dialog")).toContainText("Delete this Chore?");

  // The New dialog by the type's title too; the designer's preview shows a row's moves by their titles.
  expect((await page.request.post(`/api/apps/${appId}/pages/task`, { data: { values: { title: "Mop" } } })).status()).toBe(201);
  await page.goto(`/a/${appId}/task`);
  await page.getByTestId("add-entity").click();
  await expect(page.getByRole("dialog")).toContainText("New Chore");
  await page.goto(`/apps/${appId}/edit`);
  await page.getByTestId("tab-pages").click();
  await expect(page.getByTestId("page-preview").getByTestId("entity-row").filter({ hasText: "Mop" })).toContainText("Under way");
});

// M76-T5: a field's control picked on its row in Types: only its kind's, with how it is then read, entered and filtered
test("the designer picks a field's control on its row: its kind's only, a select's source, a list's values", async ({ page }) => {
  const name = unique("Picks");
  await page.goto("/apps/new");
  await page.getByTestId("start-empty").click();
  await page.getByTestId("tab-yaml").click();
  await page.getByTestId("app-source").fill(`title: ${name}
types:
  memo:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tags: { type: list, of: text }
      kind: { type: enum, values: [idea, note] }
      due: { type: date }
      topic: { type: text }
      owner: { type: ref, to: person }
      count: { type: number }
  person:
    key: email
    titleField: name
    fields:
      email: { type: email }
      name: { type: text }
      team: { type: text }
`);
  await page.getByTestId("tab-types").click();
  const row = (field: string) => page.getByTestId("field-row").filter({ has: page.locator(`input[value="${field}"]`) });
  // Only the controls its kind has; none for a number.
  await expect(row("kind").getByTestId("field-control").locator("option")).toHaveText(["its default", "buttons"]);
  await expect(row("count").getByTestId("field-control")).toHaveCount(0);
  await expect(row("kind").getByTestId("field-control-faces")).toHaveText("read as a badge · entered with a select · filtered by a dropdown");
  await row("kind").getByTestId("field-control").selectOption("buttons");
  await expect(row("kind").getByTestId("field-control-faces")).toHaveText("read as a badge · entered with a row of buttons · filtered by buttons");
  await row("due").getByTestId("field-control").selectOption("calendar");
  await row("tags").getByTestId("field-control").selectOption("chips");
  let source = await yaml(page);
  expect(source).toContain("kind: { type: enum, values: [idea, note], control: buttons }");
  expect(source).toContain("due: { type: date, control: calendar }");
  expect(source).toContain("tags: { type: list, of: text, control: chips }");
  // Back to its default: nothing written.
  await row("due").getByTestId("field-control").selectOption("");
  expect(await yaml(page)).toContain("due: { type: date }");

  // A list of text's values: then picked, its controls checks (the default) or buttons; chips no longer fit.
  await commit(page, "field-list-values", "home, work");
  await expect(row("tags").getByTestId("field-control").locator("option")).toHaveText(["its default", "buttons"]);
  expect(await yaml(page)).toContain("tags: { type: list, of: text, values: [home, work] }");

  // A ref's select: of its type, each shown by a field picked; a text's: of the type picked, holding one of its fields.
  await row("owner").getByTestId("field-control").selectOption("select");
  await row("owner").getByTestId("field-control-display").selectOption("name");
  await row("topic").getByTestId("field-control").selectOption("select");
  await row("topic").getByTestId("field-control-from").selectOption("person");
  await row("topic").getByTestId("field-control-value").selectOption("team");
  await expect(row("topic").getByTestId("field-control-faces")).toHaveText("read as the text · entered with a select of its source · filtered by a dropdown of its source");
  // Back to its title: nothing written for it; another type: what it held and showed go.
  await row("topic").getByTestId("field-control-display").selectOption("name");
  await row("topic").getByTestId("field-control-display").selectOption("");
  expect(await yaml(page)).toContain("topic: { type: text, control: { select: { from: person, value: team } } }");
  await row("topic").getByTestId("field-control-from").selectOption("memo");
  expect(await yaml(page)).toContain("topic: { type: text, control: { select: { from: memo } } }");
  await row("topic").getByTestId("field-control-from").selectOption("person");
  await row("topic").getByTestId("field-control-value").selectOption("team");
  source = await yaml(page);
  expect(source).toContain("owner: { type: ref, to: person, control: { select: { display: name } } }");
  expect(source).toContain("topic: { type: text, control: { select: { from: person, value: team } } }");
  expect(checkAppSource(source).errors).toEqual([]);
  expect(await unexplained(page.getByTestId("types-tab"))).toEqual([]);

  // A kind changed: a control it hasn't goes.
  await row("kind").getByTestId("field-kind").selectOption("yesno");
  expect(await yaml(page)).toContain("kind: { type: yesno }");
});
