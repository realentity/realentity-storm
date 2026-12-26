import { expect, test, type Page } from "@playwright/test";
import { acronymOf, createPipeline, openAppPage, startRun, unique } from "./support";

/** The calendar of a list opened while it has no items, and what saves one for each of these days. */
async function emptyCalendar(page: Page) {
  const name = unique("Plans");
  const label = `Plans ${name.split(" ")[1]}`;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  plan:
    key: id
    fields:
      id: { type: text, required: true }
      due: { type: date, control: calendar }
pages:
  - list: plan
    menu: { label: "${label}" }
    filters: [due]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const save = async (...days: string[]) => {
    const pipeline = await createPipeline(
      page,
      `title: ${unique("Plan reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: plan
      items:
${days.map((day) => `        - { id: "${day}", due: "${day}" }\n`).join("")}`,
    );
    await startRun(page, pipeline.pipelineId);
  };
  await openAppPage(page, label);
  const calendar = page.getByTestId("filter-due");
  const month = calendar.getByTestId("calendar-month");
  await expect(month).toBeVisible();
  await expect(month).not.toHaveText("March 2024");
  return { calendar, month, save };
}

test("a calendar opened before there are items shows the latest marked day's month once they come, and stays there", async ({ page }) => {
  const { calendar, month, save } = await emptyCalendar(page);
  const rows = page.getByTestId("entity-row");
  await save("2024-02-05", "2024-03-14");
  await expect(rows).toHaveCount(2, { timeout: 20_000 });
  await expect(month).toHaveText("March 2024");
  // A later day marked doesn't move it.
  await save("2024-05-20");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  await expect(month).toHaveText("March 2024");
  // A day picked and cleared in another month leaves it there.
  await calendar.getByRole("button", { name: "Previous month" }).click();
  await calendar.locator('[data-day="2024-02-05"]').click();
  await expect(rows).toHaveCount(1);
  await calendar.locator('[data-day="2024-02-05"]').click();
  await expect(rows).toHaveCount(3);
  await expect(month).toHaveText("February 2024");
});

test("a calendar's month chosen before there are items stays when they come", async ({ page }) => {
  const { calendar, month, save } = await emptyCalendar(page);
  const first = await month.textContent();
  await calendar.getByRole("button", { name: "Next month" }).click();
  await expect(month).not.toHaveText(first!);
  const chosen = (await month.textContent())!;
  await save("2024-03-14");
  await expect(page.getByTestId("entity-row")).toHaveCount(1, { timeout: 20_000 });
  await expect(month).toHaveText(chosen);
});

// M65-I3: a list's controls from YAML: tags as chips (several picked), a calendar of days, buttons; the filter and the
// search in the link, so a link opens the list as it was.
test("a list filters by chips, a calendar day and buttons, and opens from its link filtered", async ({ page }) => {
  const name = unique("Notes");
  const label = `Notes ${name.split(" ")[1]}`;
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
icon: bookmark
types:
  note:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text, required: true }
      tags: { type: list, of: text, control: chips }
      due: { type: date, control: calendar }
      kind: { type: enum, values: [idea, note], control: buttons }
pages:
  - list: note
    menu: { label: "${label}" }
    columns: [title, tags, due, kind]
    sort: title
    filters: [tags, due, kind]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Note reader")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with:
      type: note
      items:
        - { id: a, title: Alpha, tags: [home, work], due: "2026-11-10", kind: idea }
        - { id: b, title: Beta, tags: [Home], due: "2026-11-20", kind: note }
        - { id: c, title: Gamma, due: "2026-10-05", kind: note }
`,
  );
  await startRun(page, pipeline.pipelineId);

  await openAppPage(page, label);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(3, { timeout: 20_000 });
  const list = page.url();
  // A list of text read as chips.
  await expect(rows.nth(0).getByTestId("value-chips")).toHaveText(/home\s*work/);

  // Chips of the tags in use, with counts (without case: home twice); several picked match any.
  const tags = page.getByTestId("filter-tags");
  await expect(tags.locator('[data-value="home"]')).toContainText("2");
  await tags.locator('[data-value="home"]').click();
  await expect(rows).toHaveCount(2);
  await expect(page).toHaveURL(/f\.tags=home/);
  await tags.locator('[data-value="work"]').click();
  await expect(rows).toHaveCount(2);
  await tags.locator('[data-value="home"]').click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await tags.getByRole("button", { name: "All" }).click();
  await expect(rows).toHaveCount(3);

  // The calendar opens on the latest day marked; a day picks it, again clears it.
  const calendar = page.getByTestId("filter-due");
  await expect(calendar.getByTestId("calendar-month")).toHaveText("November 2026");
  await expect(calendar.locator('[data-day="2026-11-10"]')).toHaveAttribute("data-count", "1");
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Beta");
  await expect(page).toHaveURL(/f\.due=2026-11-20/);
  // Facets: the tags' counts are of what the day leaves (Beta's, spelled as it has it).
  await expect(tags.locator('[data-value="Home"]')).toContainText("1");
  await expect(tags.locator('[data-value="work"]')).toHaveCount(0);
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(3);
  await calendar.getByRole("button", { name: "Previous month" }).click();
  await expect(calendar.getByTestId("calendar-month")).toHaveText("October 2026");
  await expect(calendar.locator('[data-day="2026-10-05"]')).toHaveAttribute("data-count", "1");

  // Buttons of an enum's values.
  await page.getByTestId("filter-kind").getByRole("button", { name: "note" }).click();
  await expect(rows).toHaveCount(2);

  // A link opens the list filtered, searched, its controls showing it.
  await page.goto(`${list}?f.tags=work`);
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await expect(tags.locator('[data-value="work"]')).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${list}?q=gam`);
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Gamma");
  await expect(page.getByLabel("Search")).toHaveValue("gam");
  // Back: the list as it was before.
  await page.goBack();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Alpha");
  await expect(page.getByLabel("Search")).toHaveValue("");
});

// M65-I3 (tags typed and saved), M65-T8: tags typed one per line, cleaned on save; a list grouped by them, a task
// under each of its tags, one without under "No tag".
test("tags typed on the form are saved as a list; the list groups a task under each of its tags", async ({ page }) => {
  const name = unique("Chores");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      tag: { type: list, of: text, control: chips }
pages:
  - list: task
    add: true
    columns: [title, tag]
    group: { by: tag }
    sort: title
  - form: task
    fields: [title, tag]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const add = async (title: string, tags: string) => {
    await page.goto(`/a/${appId}/task`);
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Title").fill(title);
    await form.getByLabel("Tag").fill(tags);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
  };
  // M76-T3: typed as chips, a comma after each; the same tag in another case kept once (the api's).
  await add("Buy milk", "errands, Home ,,home");
  await expect(page.getByTestId("entity-fields")).toContainText(/errands.*Home/);
  await add("Call the plumber", "home");
  await add("Read", "");

  await page.goto(`/a/${appId}/task`);
  const groups = page.getByTestId("entity-group");
  await expect(groups).toHaveCount(3);
  await expect(groups.nth(0)).toHaveText(/errands\s*1/);
  await expect(groups.nth(1)).toHaveText(/Home\s*2/);
  await expect(groups.nth(2)).toHaveText(/No tag\s*1/);
  const rows = page.getByTestId("entity-row");
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0).getByTestId("value-chips")).toHaveText(/errands\s*Home/);
});

// M76-T2: a field is read by its control wherever it is shown: the list, the view page, a related list.
test("a list of text with chips or with values reads as chips on the list, the view and a related list", async ({ page }) => {
  const name = unique("Crew");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  project:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
      project: { type: ref, to: project }
      tag: { type: list, of: text, control: chips }
      skills: { type: list, of: text, values: [go, sql, rust] }
      notes: { type: list, of: text }
pages:
  - list: task
    columns: [title, tag, skills, notes]
  - view: project
    related:
      - { type: task, by: project, columns: [title, tag, skills] }
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Crew reader")}
app: ${acronymOf(name)}
steps:
  - id: projects
    type: data.save
    with:
      type: project
      items:
        - { id: p1, title: Roof }
  - id: tasks
    type: data.save
    with:
      type: task
      items:
        - { id: t1, title: Tiles, project: p1, tag: [home, urgent], skills: [go, sql], notes: [one, two] }
`,
  );
  await startRun(page, pipeline.pipelineId);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/apps/${appId}/pages/task`)).json()) as { rows: unknown[] }).rows.length)
    .toBe(1);

  await page.goto(`/a/${appId}/task`);
  const row = page.getByTestId("entity-row").first();
  await expect(row.getByTestId("value-chips")).toHaveCount(2);
  await expect(row.getByTestId("value-chips").nth(0)).toHaveText(/home\s*urgent/);
  await expect(row.getByTestId("value-chips").nth(1)).toHaveText(/go\s*sql/);
  // A list of text without a control: joined by commas.
  await expect(row).toContainText("one, two");

  await page.goto(`/a/${appId}/task/t1`);
  const fields = page.getByTestId("entity-fields");
  await expect(fields.getByTestId("value-chips")).toHaveCount(2);
  await expect(fields).toContainText("one, two");

  await page.goto(`/a/${appId}/project/p1`);
  const related = page.getByTestId("related-task").getByTestId("related-row");
  await expect(related).toHaveCount(1);
  await expect(related.getByTestId("value-chips")).toHaveCount(2);
  await expect(related.getByTestId("value-chips").nth(1)).toHaveText(/go\s*sql/);
});

// M76-T3: a field is entered by its control: buttons, a switch, chips, checks, toggles, a select from its source.
test("a form enters each field by its control, a select's choices from its source", async ({ page }) => {
  const name = unique("Gear");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  maker:
    key: id
    titleField: name
    fields:
      id: { type: text, required: true }
      name: { type: text }
      active: { type: yesno }
      country: { type: text }
  item:
    key: id
    titleField: title
    mine: true
    fields:
      id: { type: text, auto: true }
      title: { type: text, required: true }
      size: { type: enum, values: [s, m, l], control: buttons }
      packed: { type: yesno, control: switch }
      tags: { type: list, of: text, control: chips }
      seasons: { type: list, of: text, values: [spring, summer, winter] }
      uses: { type: list, of: text, values: [hike, camp, ski], control: buttons }
      maker: { type: ref, to: maker, control: { select: { where: [{ field: active, op: eq, value: true }], sort: -name } } }
      origin: { type: text, control: { select: { from: maker, value: country, display: country } } }
pages:
  - list: item
    add: true
    columns: [title, size, packed, tags, seasons, uses, maker, origin]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Gear makers")}
app: ${acronymOf(name)}
steps:
  - id: makers
    type: data.save
    with:
      type: maker
      items:
        - { id: m1, name: Zeta, active: true, country: Norway }
        - { id: m2, name: Alpha, active: true, country: Italy }
        - { id: m3, name: Gone Co, active: false, country: Peru }
        - { id: m4, name: Beta, active: false, country: Italy }
`,
  );
  await startRun(page, pipeline.pipelineId);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/apps/${appId}/pages/maker`)).json()) as { rows: unknown[] }).rows.length)
    .toBe(4);

  await page.goto(`/a/${appId}/item`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Title").fill("Tent");
  // An enum's buttons: one pressed.
  const size = form.getByTestId("buttons-size");
  await size.getByRole("button", { name: "m" }).click();
  await size.getByRole("button", { name: "l" }).click();
  await expect(size.getByRole("button", { name: "l" })).toHaveAttribute("aria-pressed", "true");
  await expect(size.getByRole("button", { name: "m" })).toHaveAttribute("aria-pressed", "false");
  // A yes/no's switch.
  await form.getByTestId("switch-packed").getByRole("switch").check();
  await expect(form.getByTestId("switch-packed")).toContainText("Yes");
  // Chips: typed, Enter after each, the same once; one removed with ×.
  const tags = form.getByLabel("Tags");
  for (const tag of ["light", "green", "light", "old"]) {
    await tags.fill(tag);
    await tags.press("Enter");
  }
  await form.getByRole("button", { name: "Remove old" }).click();
  await expect(form.getByTestId("chips-tags").getByTestId("chip")).toHaveText(["light", "green"]);
  // Several typed at once, a comma after each; the last added when the input is left.
  await tags.fill("blue,red");
  await form.getByLabel("Title").click();
  await expect(form.getByTestId("chips-tags").getByTestId("chip")).toHaveText(["light", "green", "blue", "red"]);
  // A list's values: checks by default, toggles with buttons.
  await form.getByTestId("checks-seasons").getByLabel("winter").check();
  await form.getByTestId("checks-seasons").getByLabel("summer").check();
  const uses = form.getByTestId("toggles-uses");
  await uses.getByRole("button", { name: "camp" }).click();
  await uses.getByRole("button", { name: "ski" }).click();
  // Pressed again: off.
  await uses.getByRole("button", { name: "ski" }).click();
  await expect(uses.getByRole("button", { name: "ski" })).toHaveAttribute("aria-pressed", "false");
  // A select: its source's, narrowed (only the active makers) and in its sort; a text's holding another field.
  const maker = form.getByTestId("ref-maker");
  await expect(maker.locator("option")).toHaveText(["Choose one…", "Zeta", "Alpha"]);
  await maker.selectOption({ label: "Zeta" });
  const origin = form.getByTestId("ref-origin");
  // Each value once (two makers are Italian), by label when the select has no sort.
  await expect(origin.locator("option")).toHaveText(["Choose one…", "Italy", "Norway", "Peru"]);
  await origin.selectOption("Norway");
  await form.getByRole("button", { name: "Add" }).click();

  await expect(page.getByRole("heading", { name: "Tent" })).toBeVisible();
  const fields = page.getByTestId("entity-fields");
  await expect(fields).toContainText("l");
  await expect(fields).toContainText("yes");
  await expect(fields.getByTestId("value-chips").nth(0)).toHaveText(/light\s*green\s*blue\s*red/);
  // In the values' order, as picked.
  await expect(fields.getByTestId("value-chips").nth(1)).toHaveText(/summer\s*winter/);
  await expect(fields.getByTestId("value-chips").nth(2)).toHaveText("camp");
  await expect(fields).toContainText("Zeta");
  await expect(fields).toContainText("Norway");
});

// M76-T4: a related list's filters drawn by their fields' controls, their choices and counts its own.
test("a related list filters by chips (several as any), a calendar day and a select of its source", async ({ page }) => {
  const name = unique("Site");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  person:
    key: name
    fields:
      name: { type: text, required: true }
      active: { type: yesno }
  project:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
  task:
    key: id
    titleField: title
    fields:
      id: { type: text, required: true }
      title: { type: text }
      project: { type: ref, to: project }
      tag: { type: list, of: text, control: chips }
      due: { type: date, control: calendar }
      owner: { type: ref, to: person, control: { select: { where: [{ field: active, op: eq, value: true }] } } }
pages:
  - list: task
    add: true
  - form: task
    fields: [title, tag]
  - view: project
    related:
      - { type: task, by: project, columns: [title], filters: [tag, due, owner], add: true }
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const pipeline = await createPipeline(
    page,
    `title: ${unique("Site reader")}
app: ${acronymOf(name)}
steps:
  - id: people
    type: data.save
    with:
      type: person
      items:
        - { name: Ann, active: true }
        - { name: Cid, active: false }
  - id: projects
    type: data.save
    with:
      type: project
      items:
        - { id: p1, title: Roof }
        - { id: p2, title: Barn }
  - id: tasks
    type: data.save
    with:
      type: task
      items:
        - { id: t1, title: Tiles, project: p1, tag: [home, urgent], due: "2026-11-10", owner: Ann }
        - { id: t2, title: Gutter, project: p1, tag: [home], due: "2026-11-20" }
        - { id: t3, title: Paint, project: p1, tag: [outside], due: "2026-11-20" }
        - { id: t4, title: Doors, project: p2, tag: [farm], due: "2026-11-20" }
`,
  );
  await startRun(page, pipeline.pipelineId);
  await expect
    .poll(async () => ((await (await page.request.get(`/api/apps/${appId}/pages/task`)).json()) as { rows: unknown[] }).rows.length)
    .toBe(4);

  await page.goto(`/a/${appId}/project/p1`);
  const related = page.getByTestId("related-task");
  const rows = related.getByTestId("related-row");
  await expect(rows).toHaveCount(3);
  // Chips of Roof's tags only, with counts; several picked match any.
  const tags = related.getByTestId("related-filter-tag");
  await expect(tags.locator('[data-value="home"]')).toContainText("2");
  await expect(tags.locator('[data-value="farm"]')).toHaveCount(0);
  await tags.locator('[data-value="urgent"]').click();
  await expect(rows).toHaveCount(1);
  await tags.locator('[data-value="outside"]').click();
  await expect(rows).toHaveCount(2);
  // An add takes the tags picked.
  await related.getByTestId("related-add-task").click();
  await expect(page.getByTestId("chips-tag").getByTestId("chip")).toHaveText(["urgent", "outside"]);
  await page.keyboard.press("Escape");
  await tags.getByRole("button", { name: "All" }).click();
  await expect(rows).toHaveCount(3);
  // A calendar of Roof's days: the 20th has two.
  const calendar = related.getByTestId("related-filter-due");
  await expect(calendar.locator('[data-day="2026-11-20"]')).toHaveAttribute("data-count", "2");
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(2);
  await calendar.locator('[data-day="2026-11-20"]').click();
  await expect(rows).toHaveCount(3);
  // A select of its source's data items: only the active people.
  const owner = related.getByTestId("related-filter-owner");
  await expect(owner.locator("option")).toHaveText(["Owner: all", "Owner: Ann"]);
  await owner.selectOption("Ann");
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0)).toContainText("Tiles");
});
