import { expect, test, type Page } from "@playwright/test";
import { addCredentialForNeed, installExample, openGate, pipelineIdOf, runOf, waitForRun } from "./support";

// M73-T6: Server ops through the UI, installed from the gallery, each of its 8 pipelines started the way it starts.
// The checks, the database, GitHub and the runbooks' hooks are stand-ins (src/test-steps.ts); Telegram too.

const DATABASE = "postgresql://reader:made-up@db.example.org:5432/app";

/** Server ops installed, its database chosen on its page. */
async function install(page: Page): Promise<string> {
  const appId = await installExample(page, "server-ops");
  await addCredentialForNeed(page, "database", DATABASE);
  return appId;
}

async function add(page: Page, appId: string, type: string, values: Record<string, unknown>): Promise<void> {
  const added = await page.request.post(`/api/apps/${appId}/pages/${type}`, { data: { values } });
  expect(added.status(), await added.text()).toBe(201);
}

async function enable(page: Page, appId: string, name: string): Promise<string> {
  const pipelineId = await pipelineIdOf(page, appId, name);
  await page.goto(`/pipelines/${pipelineId}`);
  await page.getByTestId("enable-pipeline").click();
  await expect(page.getByTestId("enable-pipeline")).toBeChecked();
  return pipelineId;
}

/** Started from a button on a list or an item's page: the run it opened, once it has the status. */
async function pressed(page: Page, button: string, status = "DONE") {
  await page.getByRole("button", { name: button }).click();
  const asked = page.getByRole("dialog");
  if (await asked.isVisible().catch(() => false)) await asked.getByRole("button", { name: button }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  return waitForRun(page, page.url().split("/").pop()!, status);
}

/** Waits until the incident has the status on the incidents' list (its stage cell, not its move buttons). */
async function incidentIs(page: Page, appId: string, title: string, status: string): Promise<void> {
  await expect
    .poll(
      async () => {
        await page.goto(`/a/${appId}/incident`);
        await page.getByTestId("entity-row").filter({ hasText: title }).first().waitFor();
        return page.getByTestId("entity-row").filter({ hasText: title }).getByRole("cell", { name: status, exact: true }).count();
      },
      { timeout: 20_000 },
    )
    .toBe(1);
}

const told = (run: { steps: { stepKey: string; status: string; input: unknown }[] }, key: string) =>
  run.steps.filter((s) => s.stepKey === key && s.status === "DONE").map((s) => (s.input as { text: string }).text);

test("Server ops: monitors checked from their list, one down opens an incident, its runbook offered and run after its gate", async ({
  page,
}) => {
  const appId = await install(page);
  // Offer a fix, on: a monitor down proposes its runbooks.
  const offer = await enable(page, appId, "Offer a fix");
  try {
    // Two web monitors (an address with "down" in it is down) and a TCP one, added on the list.
    await page.goto(`/a/${appId}/monitor`);
    for (const [name, kind, where] of [
      ["nas", "http", "https://nas.home.example:5001/"],
      ["shop", "http", "https://down.shop.example/"],
      ["router", "tcp", "router.home.example"],
    ] as const) {
      await page.getByTestId("add-entity").click();
      const form = page.getByTestId("add-form");
      await form.getByLabel("Name").fill(name);
      await form.getByLabel("Kind").selectOption(kind);
      if (kind === "http") await form.getByLabel("Address").fill(where);
      else {
        await form.getByLabel("Host").fill(where);
        await form.getByLabel("Port").fill("22");
      }
      await form.getByRole("button", { name: "Add" }).click();
      await expect(page.getByRole("heading", { name })).toBeVisible();
      await page.goto(`/a/${appId}/monitor`);
    }
    // A push monitor: its form asks how often a report is expected, no address and no tries.
    await page.getByTestId("add-entity").click();
    const pushForm = page.getByTestId("add-form");
    await pushForm.getByLabel("Name").fill("backup");
    await pushForm.getByLabel("Kind").selectOption("push");
    await expect(pushForm.getByLabel("Address")).toHaveCount(0);
    await expect(pushForm.getByLabel("Failed checks before an incident")).toHaveCount(0);
    await pushForm.getByLabel("Report expected every (hours)").fill("26");
    await pushForm.getByRole("button", { name: "Add" }).click();
    await expect(page.getByRole("heading", { name: "backup" })).toBeVisible();
    await page.goto(`/a/${appId}/monitor`);
    // shop's runbook, added on its page: a restart hook, its header encrypted.
    await page.getByTestId("entity-row").filter({ hasText: "shop" }).getByRole("link", { name: "shop", exact: true }).click();
    const runbooks = page.getByTestId("related-runbook");
    await runbooks.getByTestId("related-add-runbook").click();
    const form = page.getByTestId("related-form");
    await form.getByLabel("Name").fill("Restart shop");
    await form.getByLabel("Method").selectOption("POST");
    await form.getByLabel("Webhook").fill("https://hooks.example.org/restart-shop");
    await form.getByLabel("Authorization header").fill("Bearer made-up-restart-token");
    await form.getByRole("button", { name: "Add" }).click();
    await expect(runbooks.getByTestId("related-row")).toContainText("Restart shop");

    // Check now: shop down, the others up; an incident for shop, told.
    await page.goto(`/a/${appId}/monitor`);
    const check = await pressed(page, "Check now");
    expect(told(check, "down")).toEqual([expect.stringMatching(/^Down: shop\./)]);
    await page.goto(`/a/${appId}/monitor`);
    const row = (name: string) => page.getByTestId("entity-row").filter({ hasText: name });
    await expect(row("nas")).toContainText("up");
    await expect(row("router")).toContainText("up");
    await expect(row("shop")).toContainText("down");
    // No report yet: no status, no incident.
    await expect(row("backup")).toContainText(/push/i);
    await expect(row("backup")).not.toContainText(/\b(up|down)\b/);
    await page.goto(`/a/${appId}/incident`);
    await expect(page.getByTestId("entity-row")).toHaveCount(1);
    await expect(page.getByTestId("entity-row")).toContainText("shop is down");

    // Its runbook offered: sent once acted on, then the incident acknowledged.
    await openGate(page, "Offer a fix", "fix");
    await expect(page.getByTestId("payload")).toContainText("https://hooks.example.org/restart-shop");
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
    const runs = (await (await page.request.get(`/api/runs?pipelineId=${offer}`)).json()) as { runId: string }[];
    const fixed = await waitForRun(page, runs[0].runId, "DONE");
    expect(told(fixed, "said")).toEqual(["Ran Restart shop for shop: it answered 201."]);
    await incidentIs(page, appId, "shop is down", "Acknowledged");
  } finally {
    await page.request.patch(`/api/pipelines/${offer}`, { data: { enabled: false } });
  }
});

test("Server ops: the database checked and out of reach, an issue opened, an outside monitor's webhook, the week in numbers", async ({
  page,
}) => {
  const appId = await install(page);
  // Where issues go, with its owner's token.
  const token = await page.request.post("/api/credentials", {
    data: {
      name: `ops-github-${Date.now().toString(36)}`,
      kind: "API_KEY",
      allowedHosts: ["api.github.com"],
      secret: "github_pat_made_up_0123456789",
    },
  });
  expect(token.status(), await token.text()).toBe(201);
  await add(page, appId, "github_owner", {
    name: "acme",
    kind: "organization",
    token: ((await token.json()) as { credentialId: string }).credentialId,
  });
  await add(page, appId, "repository", { name: "acme/infra", default: true });
  const down = await enable(page, appId, "Database down");
  const alerts = await enable(page, appId, "Monitor alerts");
  try {
    // Checked from the incidents' list: 3 orders stuck opens one, told.
    await page.goto(`/a/${appId}/incident`);
    const first = await pressed(page, "Check the database now");
    expect(told(first, "tell")).toEqual([expect.stringContaining("Orders stuck for 30 minutes")]);
    await incidentIs(page, appId, "Orders stuck for 30 minutes: 3", "Open");
    const incident = page.getByTestId("entity-row").filter({ hasText: "Orders stuck for 30 minutes: 3" });

    // Its issue, proposed from its page, sent to the default repository once acted on.
    await incident.getByRole("link", { name: "Orders stuck for 30 minutes: 3" }).click();
    await page.getByRole("button", { name: "Open issue" }).click();
    await expect(page.getByRole("dialog")).toContainText("Propose a GitHub issue for this incident?");
    await page.getByRole("dialog").getByRole("button", { name: "Open issue" }).click();
    await openGate(page, "Incident issue", "issue");
    await expect(page.getByTestId("payload")).toContainText("https://api.github.com/repos/acme/infra/issues");
    await expect(page.getByTestId("payload")).toContainText("Orders stuck for 30 minutes is 3, fine at 0.");
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
    await incidentIs(page, appId, "Orders stuck", "Acknowledged");

    // Back at 0: resolved. Then out of reach: the check fails, and Database down opens one.
    await pressed(page, "Check the database now");
    await incidentIs(page, appId, "Orders stuck", "Resolved");
    await pressed(page, "Check the database now", "FAILED");
    await expect
      .poll(async () => ((await (await page.request.get(`/api/runs?pipelineId=${down}`)).json()) as unknown[]).length, { timeout: 20_000 })
      .toBe(1);
    await incidentIs(page, appId, "The database check fails", "Open");
    const connection = page.getByTestId("entity-row").filter({ hasText: "The database check fails" });

    // Its Fix: no runbook for the connection, said so.
    await connection.getByRole("link", { name: "The database check fails" }).click();
    const fix = await pressed(page, "Fix");
    expect(told(fix, "nothing")).toEqual(["No runbook for connection: add one on its monitor's page, under Runbooks."]);

    // An outside monitor's webhook (a bearer token): down opens an incident, up resolves it.
    await page.goto(`/pipelines/${alerts}`);
    await page.getByTestId("webhook-rotate").click();
    const address = await page.getByTestId("webhook-address").innerText();
    const secret = await page.getByTestId("webhook-secret").locator("code").innerText();
    const call = async (body: Record<string, unknown>) =>
      expect(
        (
          await page.request.post(`/api/hooks/${/\/hooks\/([A-Za-z0-9_-]{43})$/.exec(address)![1]}`, {
            headers: { authorization: `Bearer ${secret}` },
            data: body,
          })
        ).status(),
      ).toBe(202);
    await call({ monitor: "backup", status: "down", message: "No backup since Monday" });
    await incidentIs(page, appId, "backup is down", "Open");
    await call({ monitor: "backup", status: "up" });
    await incidentIs(page, appId, "backup is down", "Resolved");

    // The week, run by hand: three incidents, one still open.
    await page.goto(`/pipelines/${await pipelineIdOf(page, appId, "Week")}`);
    await page.getByTestId("run-now").click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    const [text] = told(await waitForRun(page, page.url().split("/").pop()!, "DONE"), "tell");
    expect(text).toMatch(/^Incidents last week: 3 \((database 2, monitor 1|monitor 1, database 2)\)\n/);
    expect(text).toContain("\n1 still open: The database check fails");
    expect((await runOf(page, first.runId)).status).toBe("DONE");
  } finally {
    for (const id of [down, alerts]) await page.request.patch(`/api/pipelines/${id}`, { data: { enabled: false } });
  }
});
