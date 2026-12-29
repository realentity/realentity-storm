import { exampleYaml } from "@realentity/storm-shared/example-files";
import { expect, test } from "@playwright/test";
import { acronymOf, chooseForButtons, createPipeline, startRun, unique, openAppPage } from "./support";

// M32-E1: a comment on a job, a move to Favorite, then Apply starts its pipeline; a type of mine added by hand
test("an entity's form, stage and button; a type of mine added from its list", async ({ page }) => {
  const name = unique("Jobs");
  const label = `Jobs ${name.split(" ")[1]}`;
  const submit = unique("Job submit");
  const appSource = `title: ${name}
types:
  job:
    key: url
    titleField: title
    stages:
      field: status
      initial: new
      states: [new, favorite, applied]
      moves:
        - { from: new, to: [favorite] }
        - { from: favorite, to: [applied] }
    fields:
      url: { type: url, required: true }
      title: { type: text, required: true }
      comments: { type: longtext, mine: true }
  company:
    mine: true
    key: name
    fields:
      name: { type: text, required: true }
      email: { type: email }
pages:
  - list: job
    menu: { label: "${label}" }
  - view: job
    actions:
      - { label: Apply, run: ${acronymOf(submit)}, when: { status: favorite }, confirm: "Apply to this job?" }
`;
  const created = await page.request.post("/api/apps", { data: { source: appSource } });
  expect(created.status(), await created.text()).toBe(201);
  const submitted = await createPipeline(
    page,
    `title: ${submit}
app: ${acronymOf(name)}
trigger: { on: entity.action, type: job }
steps:
  - id: reply
    type: test.send
    with: { to: "me@example.org", body: "Applying to {{trigger.item.title}}: {{trigger.item.comments}}" }
`,
  );
  await chooseForButtons(page, ((await created.json()) as { appId: string }).appId, appSource, { [acronymOf(submit)]: submitted.pipelineId });
  const collect = await createPipeline(
    page,
    `title: ${unique("Job collect")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with: { type: job, items: [{ url: "https://jobs.example.org/1", title: "Staff engineer" }] }
`,
  );
  await startRun(page, collect.pipelineId);

  await openAppPage(page, label);
  await expect(page.getByTestId("entity-row")).toHaveCount(1, { timeout: 20_000 });
  await page.getByRole("link", { name: "Staff engineer" }).click();

  // No Apply until it is a favorite.
  await expect(page.getByTestId("stage-value")).toHaveText("New");
  await expect(page.getByTestId("entity-action")).toHaveCount(0);
  await page.getByTestId("entity-form").getByLabel("Comments").fill("Great team");
  await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("entity-fields")).toContainText("Great team");

  await page.getByTestId("stage-move").filter({ hasText: "Favorite" }).click();
  await expect(page.getByTestId("stage-value")).toHaveText("Favorite");
  await expect(page.getByTestId("stage-move")).toHaveText(["Applied"]);

  await page.getByTestId("entity-action").filter({ hasText: "Apply" }).click();
  await expect(page.getByText("Apply to this job?")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Apply" }).click();
  await expect(page).toHaveURL(/\/runs\//);
  await expect(page.getByText(submit).first()).toBeVisible();

  // A type of mine: added from its list, then deleted.
  const app = (await (await page.request.get("/api/apps")).json()) as { appId: string; name: string }[];
  const appId = app.find((a) => a.name === name)!.appId;
  await page.goto(`/a/${appId}/company`);
  await page.getByTestId("add-entity").click();
  await page.getByTestId("add-form").getByLabel("Name").fill("Acme");
  await page.getByTestId("add-form").getByLabel("Email").fill("jobs@acme.example.org");
  await page.getByTestId("add-form").getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Acme" })).toBeVisible();
  await page.getByTestId("delete-entity").click();
  await page.getByTestId("confirm-delete").click();
  await expect(page.getByText("No company yet.")).toBeVisible();
});

// M45-E1: a type pipelines write, added by hand too; a field set over the pipeline's, then reset; deleted
test("an entity added by hand next to a pipeline's; a field set over the pipeline's and reset", async ({ page }) => {
  const name = unique("Tasks");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  task:
    key: title
    fields:
      title: { type: text, required: true }
      tag: { type: enum, values: [home, work] }
      due: { type: date }
pages:
  - list: task
    add: true
  - form: task
    fields: [tag, due]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const collect = await createPipeline(
    page,
    `title: ${unique("Task collect")}
app: ${acronymOf(name)}
steps:
  - id: save
    type: data.save
    with: { type: task, items: [{ title: "Water the plants", tag: home }] }
`,
  );
  await startRun(page, collect.pipelineId);

  await page.goto(`/a/${appId}/task`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1, { timeout: 20_000 });
  await page.getByTestId("add-entity").click();
  await page.getByTestId("add-form").getByLabel("Title").fill("Renew the passport");
  await page.getByTestId("add-form").getByLabel("Tag").selectOption("work");
  await page.getByTestId("add-form").getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("heading", { name: "Renew the passport" })).toBeVisible();
  await page.getByTestId("delete-entity").click();
  await page.getByTestId("confirm-delete").click();
  await expect(page.getByTestId("entity-row")).toHaveCount(1);

  // The pipeline's task: the form shows its tag; set over it, then reset to it.
  await page.getByRole("link", { name: "Water the plants" }).click();
  const form = page.getByTestId("entity-form");
  await expect(form.getByLabel("Tag")).toHaveValue("home");
  await form.getByLabel("Tag").selectOption("work");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("entity-fields")).toContainText("work");
  await expect(page.getByTestId("written-tag")).toContainText("home");
  await page.getByTestId("reset-tag").click();
  await expect(page.getByTestId("written-tag")).toHaveCount(0);
  await expect(form.getByLabel("Tag")).toHaveValue("home");
  await expect(page.getByTestId("entity-fields")).toContainText("home");
});

// M46-E1: an image and a file uploaded on the form; the image's thumbnail on the list and the page, the file a link
test("an image and a file on an App's form: a thumbnail on the list and the page, the file a download", async ({ page }) => {
  const name = unique("Papers");
  const created = await page.request.post("/api/apps", {
    data: {
      source: `title: ${name}
types:
  paper:
    key: title
    fields:
      title: { type: text, required: true }
      scan: { type: image }
      receipt: { type: file }
pages:
  - list: paper
    add: true
    columns: [scan, title, receipt]
  - form: paper
    fields: [scan, receipt]
`,
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  // A 1×1 PNG and a small PDF, made up.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const pdf = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

  await page.goto(`/a/${appId}/paper`);
  await page.getByTestId("add-entity").click();
  const form = page.getByTestId("add-form");
  await form.getByLabel("Title").fill("Washing machine");
  await form.getByLabel("Scan").setInputFiles({ name: "warranty.png", mimeType: "image/png", buffer: png });
  await expect(page.getByTestId("file-scan").getByRole("link", { name: "warranty.png" })).toBeVisible();
  await form.getByLabel("Receipt").setInputFiles({ name: "receipt.pdf", mimeType: "application/pdf", buffer: pdf });
  await expect(page.getByTestId("file-receipt").getByRole("link", { name: "receipt.pdf" })).toBeVisible();
  await form.getByRole("button", { name: "Add" }).click();

  await expect(page.getByRole("heading", { name: "Washing machine" })).toBeVisible();
  const image = page.getByTestId("entity-fields").getByTestId("entity-image").locator("img");
  await expect(image).toHaveAttribute("alt", "warranty.png");
  // Lazy-loaded: in view, then loaded (slower when the whole suite runs).
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 15_000 }).toBe(1);
  await expect(page.getByTestId("entity-fields").getByTestId("entity-file")).toHaveText("receipt.pdf");
  const download = page.waitForEvent("download");
  await page.getByTestId("entity-fields").getByTestId("entity-file").click();
  expect((await download).suggestedFilename()).toBe("receipt.pdf");

  // Removed on the form: gone from the page.
  await page.getByTestId("file-receipt").getByRole("button", { name: "Remove Receipt" }).click();
  await page.getByTestId("entity-form").getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("entity-fields").getByTestId("entity-file")).toHaveCount(0);

  await page.goto(`/a/${appId}/paper`);
  await expect(page.getByTestId("entity-row").getByTestId("entity-image")).toHaveCount(1);
  // Large enough on the list to tell what it is (6rem high), not wider than a column (8rem).
  const thumb = page.getByTestId("entity-row").getByTestId("entity-image").locator("img");
  await expect(thumb).toHaveCSS("max-height", "96px");
  await expect(thumb).toHaveCSS("max-width", "128px");
});

// M47-E1: a monitor added on its list, checked by the button; its status, response time chart and incident
test("Server ops: a monitor added on its form, checked by Check now: its status, chart and incident", async ({ page }) => {
  const read = (file: string) => exampleYaml(file);
  const name = unique("Server ops");
  const checks = unique("Check monitors");
  const app = read("apps/server-ops.yaml").replace("title: Server ops\nacronym: server_ops\n", `title: ${name}\nacronym: ${acronymOf(name)}\n`);
  const created = await page.request.post("/api/apps", { data: { source: app } });
  expect(created.status(), await created.text()).toBe(201);
  const appId = ((await created.json()) as { appId: string }).appId;
  const checker = await createPipeline(page, read("check_monitors.yaml").replace("title: Check monitors", `title: ${checks}`).replace("app: server_ops", `app: ${acronymOf(name)}`));
  await chooseForButtons(page, appId, app, { check_monitors: checker.pipelineId });

  await page.goto(`/a/${appId}/monitor`);
  for (const [monitor, url] of [
    ["nas", "https://nas.home.example:5001/"],
    ["shop", "https://down.shop.example/"],
  ]) {
    await page.getByTestId("add-entity").click();
    const form = page.getByTestId("add-form");
    await form.getByLabel("Name").fill(monitor);
    await form.getByLabel("Kind").selectOption("http");
    await form.getByLabel("Address").fill(url);
    await form.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: monitor })).toBeVisible();
    await page.goto(`/a/${appId}/monitor`);
  }

  await page.getByTestId("entity-action").filter({ hasText: "Check now" }).click();
  await expect(page).toHaveURL(/\/runs\//);
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 30_000 });

  await page.goto(`/a/${appId}/monitor`);
  const row = (monitor: string) => page.getByTestId("entity-row").filter({ hasText: monitor });
  await expect(row("nas")).toContainText("up");
  await expect(row("nas")).toContainText("42");
  await expect(row("shop")).toContainText("down");
  await row("nas").getByRole("link", { name: "nas", exact: true }).click();
  await expect(page.getByTestId("entity-fields").first()).toContainText("31 Jan 2027");
  await expect(page.getByRole("heading", { name: "Response time (ms)" })).toBeVisible();

  await page.goto(`/a/${appId}/incident`);
  await expect(page.getByTestId("entity-row")).toHaveCount(1);
  await expect(page.getByTestId("entity-row")).toContainText("shop is down");
});
