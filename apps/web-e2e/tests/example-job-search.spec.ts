import { expect, test } from "@playwright/test";
import { installExample, pipelineIdOf, runNow, waitForRun, withMailbox } from "./support";

// M73-T6: Job Search through the UI: installed from the gallery, its Job board run (the board's recipe is a stand-in,
// src/test-steps.ts: two employers' postings and an agency's): the agency's skipped, the others scored and kept, the
// best told; two applied for on the list; Application replies reading the mailbox (src/test-mail.ts: an interview, an
// automatic answer, a job alert): one moved to interview and told; the report counting them.
test("Job Search: postings scored and kept, an agency's skipped; applied for, an employer's reply moving one to interview", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withMailbox(page, "jobs", async () => {
    const appId = await installExample(page, "job-search");
    const [board, replies] = await Promise.all(["Job board", "Application replies"].map((name) => pipelineIdOf(page, appId, name)));

    // The board read: the agency's posting skipped, the others scored, the best told.
    const found = await waitForRun(page, await runNow(page, board), "DONE");
    const told = found.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
    expect(told).toEqual([
      expect.stringMatching(/^88: Senior Node\.js engineer at Nova Apps, Remote\.\n.+\nhttps:\/\/jobs\.example\.com\/p\/1$/),
    ]);
    await page.goto(`/a/${appId}/job`);
    const rows = page.getByTestId("entity-row");
    await expect(rows).toHaveText([
      /^Senior Node\.js engineer.*Nova Apps.*88/,
      /^Full-stack developer.*Bright Labs.*64/,
      /^Backend developer.*Hire Partners/,
    ]);
    await expect(rows.filter({ hasText: "Hire Partners" }).getByRole("cell", { name: "Skipped", exact: true })).toHaveCount(1);
    await rows.filter({ hasText: "Nova Apps" }).getByRole("link", { name: "Senior Node.js engineer" }).click();
    const fields = page.getByTestId("entity-fields");
    await expect(fields.filter({ hasText: "Description" })).toContainText("A product company: TypeScript and Node.js, remote.");
    await expect(fields.filter({ hasText: "As it says." })).toContainText(/Score\s*88\s*Why\s*As it says\./);

    // Applied for both employers' jobs on the list.
    await page.goto(`/a/${appId}/job`);
    for (const company of ["Nova Apps", "Bright Labs"]) {
      const row = rows.filter({ hasText: company });
      await row.getByRole("button", { name: "Applied", exact: true }).click();
      await expect(row.getByRole("cell", { name: "Applied", exact: true })).toHaveCount(1);
    }

    // The replies read: Nova Apps' invitation moves its Job to interview and is told; Bright Labs' automatic answer doesn't.
    const read = await waitForRun(page, await runNow(page, replies), "DONE");
    const news = read.steps.filter((s) => s.stepKey === "tell").map((s) => (s.input as { text: string }).text);
    expect(news).toEqual([
      "Nova Apps (Senior Node.js engineer): interview. They invite me to an interview next week\nhttps://jobs.example.com/p/1",
    ]);
    await page.goto(`/a/${appId}/job`);
    await expect(rows.filter({ hasText: "Nova Apps" }).getByRole("cell", { name: "Interview", exact: true })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Bright Labs" }).getByRole("cell", { name: "Applied", exact: true })).toHaveCount(1);

    // The report: three found, two applied, one replied and in an interview.
    await page
      .getByTestId("app-tab")
      .filter({ hasText: /^Job report$/ })
      .click();
    await expect(page.getByTestId("report-tile")).toHaveText([
      /Found\s*3/,
      /Shortlisted\s*2/,
      /Applied\s*2/,
      /Replied\s*1\s*50% of Applied/,
      /Interviews\s*1\s*50% of Applied/,
      /Rejected\s*0/,
    ]);
  });
});
