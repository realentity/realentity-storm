import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runOf } from "./support";

// M73-T6: Lockbox installed from the gallery and its Sync pressed on a bundle (lockbox.spec.ts has its pages). GitHub is
// a stand-in (src/test-steps.ts): a public key to seal secrets to, and one variable there already.
test("Lockbox: installed from the gallery, a bundle's Sync sealing its secret, creating one variable and updating another", async ({
  page,
}) => {
  const appId = await installExample(page, "lockbox");
  await expect(page.getByTestId("app-checklist")).toContainText("A GitHub owner with its token (GitHub owners)");

  // A project, its two paths, its entries, a GitHub owner with its token (lockbox.spec.ts adds them on the pages).
  const add = async (type: string, values: Record<string, unknown>) => {
    const added = await page.request.post(`/api/apps/${appId}/pages/${type}`, { data: { values } });
    expect(added.status(), await added.text()).toBe(201);
    return ((await added.json()) as { row: { key: string } }).row.key;
  };
  const secret = `postgres://reader:made-up-${Date.now().toString(36)}@db.example.org/app`;
  const token = await page.request.post("/api/credentials", {
    data: {
      name: `acme-github-${Date.now().toString(36)}`,
      kind: "API_KEY",
      allowedHosts: ["api.github.com"],
      secret: "github_pat_made_up_0123456789",
    },
  });
  expect(token.status(), await token.text()).toBe(201);
  await add("project", { name: "Acme" });
  const shared = await add("path", { project: "Acme", name: "/_backend" });
  const own = await add("path", { project: "Acme", name: "/api" });
  await add("entry", { name: "LOG_LEVEL", kind: "variable", project: "Acme", path: shared, environment: "production", value: "warn" });
  await add("entry", { name: "LOG_LEVEL", kind: "variable", project: "Acme", path: own, environment: "production", value: "info" });
  await add("entry", { name: "REGION", kind: "variable", project: "Acme", path: own, environment: "production", value: "eu-west-1" });
  await add("entry", { name: "DATABASE_URL", kind: "secret", project: "Acme", path: own, environment: "production", secret });
  await add("entry", { name: "STAGING_ONLY", kind: "variable", project: "Acme", path: own, environment: "staging", value: "x" });
  await add("github_owner", { name: "acme", kind: "organization", token: ((await token.json()) as { credentialId: string }).credentialId });
  await add("bundle", {
    name: "acme production",
    project: "Acme",
    environment: "production",
    paths: [shared, own],
    destination: "repository",
    owner: "acme",
    repository: "backend",
  });

  // Sync is the approval: "Act without asking when I start it" on its pipeline.
  await page.goto(`/pipelines/${await pipelineIdOf(page, appId, "Sync")}`);
  await page.getByTestId("auto-approve").click();
  await page.getByTestId("auto-approve-confirm").click();
  await expect(page.getByTestId("auto-approve")).toBeChecked();

  // Pressed on the bundle's page, asked first.
  await page.goto(`/a/${appId}/bundle`);
  await page.getByTestId("entity-row").getByRole("link", { name: "acme production" }).click();
  await page.getByRole("button", { name: "Sync" }).click();
  const asked = page.getByRole("dialog");
  await expect(asked).toContainText("Send this bundle's variables and secrets to GitHub?");
  await asked.getByRole("button", { name: "Sync" }).click();
  await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("run-status")).toContainText("done", { timeout: 30_000 });
  const run = await runOf(page, page.url().split("/").pop()!);
  const sent = (key: string) =>
    run.steps
      .filter((s) => s.stepKey === key && s.status === "DONE")
      .map((s) => s.input as { method: string; url: string; body: Record<string, unknown> });

  // The secret sealed to GitHub's key: its value never in what was sent.
  const [put] = sent("putSecret");
  expect(put).toMatchObject({
    method: "PUT",
    url: "https://api.github.com/repos/acme/backend/actions/secrets/DATABASE_URL",
    body: { key_id: "e2e-key-1" },
  });
  // Sealed when sent; the run keeps it masked.
  expect(put.body.encrypted_value).toBe("***");
  expect(JSON.stringify(run)).not.toContain(secret);
  // LOG_LEVEL is there already: updated, /api's value over /_backend's; REGION created; staging's not sent.
  expect(sent("updateVariable")).toEqual([
    expect.objectContaining({
      method: "PATCH",
      url: "https://api.github.com/repos/acme/backend/actions/variables/LOG_LEVEL",
      body: expect.objectContaining({ value: "info" }),
    }),
  ]);
  expect(sent("createVariable")).toEqual([
    expect.objectContaining({
      method: "POST",
      url: "https://api.github.com/repos/acme/backend/actions/variables",
      body: expect.objectContaining({ name: "REGION", value: "eu-west-1" }),
    }),
  ]);
  expect(JSON.stringify(run.steps.map((s) => s.input))).not.toContain("STAGING_ONLY");
});
