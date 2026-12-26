import { expect, test } from "@playwright/test";
import { installExample, openProposal, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Meetings through the UI: installed from the gallery, an email account its mailbox (src/test-mail.ts: two
// people asking to meet and a newsletter; Eva answers with a time, Finn without one), Check now from the list: free
// times proposed to both, approved together; Check now again: Eva's choice booked as an event once approved, Finn's
// answer told; Meeting nudge finding nobody to nudge.
test("Meetings: two requests answered with free times, approved together; one booked from its answer, one told; no nudge due", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "meetings", async () => {
    const appId = await installExample(page, "meetings");
    const [meetings, nudge] = await Promise.all(["Meetings", "Meeting nudge"].map((name) => pipelineIdOf(page, appId, name)));
    const checkNow = async () => {
      await page.goto(`/a/${appId}/meeting`);
      await page.getByRole("button", { name: "Check now" }).click();
      await page.goto(`/pipelines/${meetings}`);
      await expect(page.getByTestId("runs").getByRole("link").first()).toBeVisible();
      return page
        .getByTestId("runs")
        .getByRole("link")
        .first()
        .getAttribute("href")
        .then((href) => href!.split("/").pop()!);
    };

    // The two requests answered with times around the busy ones, the newsletter skipped.
    const first = await checkNow();
    const proposing = await waitForRun(page, first, "WAITING_FOR_USER");
    expect(proposing.steps.find((s) => s.stepKey === "asks")!.output).toMatchObject({
      items: [{ busy: expect.stringContaining("T10:00:00 to ") }, { busy: expect.stringContaining("T10:00:00 to ") }],
    });
    await page.goto("/inbox");
    const batch = page.getByTestId("batch").filter({ hasText: "send" });
    await expect(batch.getByTestId("batch-item")).toHaveCount(2, { timeout: 20_000 });
    for (const tick of await batch.getByTestId("batch-from-data-tick").all()) await tick.check();
    await batch.getByTestId("batch-approve").click();
    const proposed = await waitForRun(page, first, "DONE");
    const sent = proposed.steps.filter((s) => s.stepKey === "send").map((s) => s.input as { to: string; subject: string });
    expect(sent.map((m) => `${m.to} ${m.subject}`).sort()).toEqual([
      "eva@partner.example Re: Could we meet?",
      "finn@client.example Re: A short call",
    ]);
    await page.goto(`/a/${appId}/meeting`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.getByRole("cell", { name: "Proposed", exact: true })).toHaveCount(2);

    // Their answers: Eva's time booked once the event is approved, Finn's without one told.
    const second = await checkNow();
    await waitForRun(page, second, "WAITING_FOR_USER");
    await openProposal(page, "Meetings", "event", 1);
    await expect(page.getByTestId("payload")).toContainText("Eva Stone: Could we meet?");
    await page.getByTestId("act").click();
    await page.getByTestId("act-confirm").click();
    await expect(page.getByTestId("decision")).toContainText("Approved");
    const booked = await waitForRun(page, second, "DONE");
    const told = booked.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
    expect(told).toEqual(['finn@client.example answered about "Re: A short call" without choosing a time: see your inbox.']);
    await page.goto(`/a/${appId}/meeting`);
    const eva = rows.filter({ hasText: "Eva Stone" });
    await expect(eva.getByRole("cell", { name: "Booked", exact: true })).toHaveCount(1);
    await eva.getByRole("link", { name: "Could we meet?" }).click();
    await expect(page.getByTestId("entity-fields").getByRole("link").first()).toHaveAttribute(
      "href",
      /^https:\/\/calendar\.example\/event\?title=Eva%20Stone/,
    );

    // Nobody to nudge: Finn answered, Eva is booked.
    const nudged = await waitForRun(page, await runNow(page, nudge), "DONE");
    expect(nudged.steps.find((s) => s.stepKey === "waiting")!.output).toEqual({ threads: [] });
  });
});
