import { defaultCatalog, type EmailMessage } from "@realentity/storm-steps";
import { type MailAttachment, type MailConnector } from "../mail/mail-connector";
import { NO_ATTENTION, type StepContext } from "../runner/step-executor";
import { EmailAttachmentsStep } from "./attachment-steps";

const context: StepContext = {
  runId: "r",
  userId: "u",
  pipelineId: "p",
  stepId: "s",
  stepKey: "files",
  itemIndex: null,
  dryRun: false,
  recordUsage: () => undefined,
  attention: NO_ATTENTION,
};

const message = (uid: number, subject: string, attachments: EmailMessage["attachments"]): EmailMessage => ({
  uid,
  messageId: `<${uid}@mail.example>`,
  threadId: `<${uid}@mail.example>`,
  inReplyTo: null,
  references: [],
  from: "office@acme.example",
  fromName: null,
  replyTo: "office@acme.example",
  to: ["me@example.com"],
  cc: [],
  subject,
  date: "2026-12-20T09:00:00.000Z",
  text: "Attached.",
  attachments,
});

/** Each message's attachments by its uid; a uid listed in `failing` can't be read. */
function fakeMail(files: Record<number, MailAttachment[]>, failing: number[] = []) {
  const asked: number[] = [];
  const mail = {
    attachments: (_who: unknown, request: { uid: number }) => {
      asked.push(request.uid);
      if (failing.includes(request.uid)) return Promise.reject(new Error("The message is gone"));
      return Promise.resolve(files[request.uid] ?? []);
    },
  } as unknown as MailConnector;
  return { mail, asked };
}

const run = (mail: MailConnector, messages: EmailMessage[], more: Record<string, unknown> = {}) =>
  new EmailAttachmentsStep(mail).execute(
    defaultCatalog()
      .get("email.attachments")!
      .input.parse({ messages, ...more }),
    context,
  ) as Promise<{
    messages: (EmailMessage & { files: { filename: string | null; text: string; truncated: boolean }[]; attachmentText: string })[];
    read: number;
    problems: string[];
  }>;

const text = (content: string, filename: string | null = null, contentType = "text/plain"): MailAttachment => ({
  filename,
  contentType,
  content: Buffer.from(content),
});

// M73-T3: the step against a fake mailbox, for what the Bills tests don't reach.
describe("email.attachments", () => {
  it("one without readable attachments isn't fetched; a file without a name is read by its type and said as an attachment", async () => {
    const { mail, asked } = fakeMail({ 2: [text("Total 42 EUR")] });
    const result = await run(mail, [
      message(1, "Photo", [{ filename: "photo.png", contentType: "image/png", size: 10 }]),
      message(2, "Note", [{ filename: null, contentType: "text/plain", size: 12 }]),
    ]);
    expect(asked).toEqual([2]);
    expect(result.messages[0]).toMatchObject({ files: [], attachmentText: "" });
    expect(result.messages[1].files).toEqual([{ filename: null, contentType: "text/plain", text: "Total 42 EUR", truncated: false }]);
    expect(result.messages[1].attachmentText).toBe("--- attachment ---\nTotal 42 EUR");
    expect(result.read).toBe(1);
  });

  it("read by its name when its type says nothing; an unreadable or empty one left out; at most maxFiles, each cut at maxChars", async () => {
    const octet = "application/octet-stream";
    const { mail } = fakeMail({
      1: [
        text("not text", "photo.png", "image/png"),
        text("  \n ", "blank.txt"),
        text("x".repeat(150), "a.md", octet),
        text("second", "b.csv", octet),
        text("third", "c.txt", octet),
      ],
    });
    const result = await run(mail, [message(1, "Files", [{ filename: "a.md", contentType: octet, size: 5 }])], {
      maxFiles: 3,
      maxChars: 100,
    });
    expect(result.messages[0].files.map((f) => [f.filename, f.truncated])).toEqual([
      ["a.md", true],
      ["b.csv", false],
    ]);
    expect(result.messages[0].attachmentText).toBe(`--- a.md ---\n${"x".repeat(100)}\n\n--- b.csv ---\nsecond`);
    expect(result.read).toBe(2);
    expect(result.problems).toEqual([]);
  });

  it("a message or a file that can't be read is said, not a failure; the others are still read", async () => {
    const { mail } = fakeMail({ 2: [text("%PDF-1.4 nothing after it", null, "application/pdf"), text("ok", "ok.txt")] }, [1]);
    const pdf = [{ filename: "bill.pdf", contentType: "application/pdf", size: 100 }];
    const result = await run(mail, [
      message(1, "Gone", pdf),
      message(2, "Here", [{ filename: "ok.txt", contentType: "text/plain", size: 2 }]),
    ]);
    expect(result.problems).toEqual(["Gone: The message is gone", expect.stringMatching(/^Here: attachment: The PDF couldn't be read/)]);
    expect(result.messages[0].files).toEqual([]);
    expect(result.messages[1].attachmentText).toBe("--- ok.txt ---\nok");
  });
});
