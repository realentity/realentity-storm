import { emailAccounts } from "@realentity/storm-db";
import { type EmailMessage } from "@realentity/storm-steps";
import { pdfWithText } from "./test-pdf";
import { testDay } from "@realentity/storm-testing";

/**
 * M73-T6: the mailbox the email steps read and send through in the browser stack (the worker's MAIL_CONNECTOR): no IMAP,
 * no SMTP. An account's inbox is the one scripted below for the start of its address (`bills-…@example.test`: Bills'),
 * dated from now; what is sent from it is kept, its Sent folder. A read continues after the last message read, as a
 * mailbox's cursor does, and a letter may come only with a later read (`read`: mail arriving between two). Some
 * addresses answer what is sent to them (REPLIES): the reply comes with the next read, in the sent message's thread. The real email steps run on it, and the model they call is the stand-in (src/test-llm.ts).
 */

interface Letter {
  from: string;
  fromName?: string;
  subject: string;
  text: string;
  /** How long ago it came, in hours. */
  hoursAgo: number;
  /** The read it comes with: 1, the first (the default), 2 the next, … */
  read?: number;
  attachments?: { filename: string; contentType: string; content: Buffer }[];
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  /** A mail server's report that it couldn't deliver. */
  bounce?: { recipient: string; status: string; permanent: boolean };
}

const DAY = 86_400_000;
const date = testDay;

/** Each App's inbox, by the start of the account's address. */
const INBOXES: Record<string, () => Letter[]> = {
  // M83-T4: Newsletter digest: two letters of DB Weekly, one of Frontend Focus, and a friend's email (not a newsletter).
  letters: () => [
    { from: "weekly@dbweekly.example", fromName: "DB Weekly", subject: "DB Weekly #200", text: "This week's newsletter: a new release. https://db.example/release", hoursAgo: 30 },
    { from: "hello@frontend.example", fromName: "Frontend Focus", subject: "Frontend Focus 12", text: "The newsletter for the web: CSS news. https://fe.example/css", hoursAgo: 10 },
    { from: "ana@friends.example", fromName: "Ana", subject: "Lunch on Friday?", text: "Are you free on Friday?", hoursAgo: 8 },
    { from: "Weekly@DBWeekly.example", fromName: "DB Weekly", subject: "DB Weekly #201", text: "This week's newsletter: indexes explained. https://db.example/indexes", hoursAgo: 5 },
  ],
  // Bills: the water company's bill a read (the third 50% above the two before, and due in ten days); with the third,
  // a bill with its amount and due date in a PDF, an offer and a receipt.
  bills: () => [
    ...[
      ["2026-08", "30.00", "", "W-0826"],
      ["2026-09", "30.00", "", "W-0926"],
      ["2026-10", "45.00", `\ndue_date: ${date(10)}`, "W-1026"],
    ].map(([period, amount, due, reference], i) => ({
      from: "invoices@water.example",
      fromName: "Water Works",
      subject: `Water invoice ${reference}`,
      text: `Dear customer,\nyour water invoice:\nissuer: Water Works\namount: ${amount}\ncurrency: EUR${due}\nperiod: ${period}\nreference: ${reference}\nisBill: yes`,
      hoursAgo: 72 - i * 12,
      read: i + 1,
    })),
    {
      from: "billing@power.example",
      fromName: "City Power",
      subject: "Your electricity invoice",
      text: "Dear customer,\nyour invoice is attached.\nissuer: City Power\nreference: P-1101\nperiod: 2026-11\ncurrency: EUR\nisBill: yes",
      hoursAgo: 20,
      read: 3,
      attachments: [
        {
          filename: "invoice-1101.pdf",
          contentType: "application/pdf",
          content: pdfWithText(`amount: 84.20; due_date: ${date(2)}`),
        },
      ],
    },
    {
      from: "news@shop.example",
      fromName: "Shop",
      subject: "Winter offers",
      text: "Up to 50% off coats this week.",
      hoursAgo: 10,
      read: 3,
    },
    {
      from: "receipts@cafe.example",
      subject: "Thanks for your visit",
      text: "Paid by card: 4.50 EUR. See you soon!",
      hoursAgo: 5,
      read: 3,
    },
  ],
  // Clients: an inquiry from a known client's company, and a job alert.
  clients: () => [
    {
      from: "jane@acme.example",
      fromName: "Jane Roe",
      subject: "API integration project",
      text: `Hello,\nan inquiry about paid work: we need our shop connected to our stock system.\nsummary: Connect the shop to the stock system through its API (score 85)\nbudget: 4000\ncurrency: EUR\ndeadline: ${date(30)}\nknown_client: Acme Ltd`,
      hoursAgo: 6,
    },
    { from: "alerts@jobs.example", subject: "New jobs for you", text: "Ten new permanent jobs match your profile.", hoursAgo: 3 },
  ],
  // Follow-ups: Bob's answer to the invoice.
  follow: () => [
    {
      from: "bob@shop.example",
      fromName: "Bob",
      subject: "Re: Invoice 42",
      text: "Thanks, paid today.",
      hoursAgo: 6 * 24,
      inReplyTo: "<invoice42@me.example>",
      references: ["<invoice42@me.example>"],
    },
  ],
  // Hiring: two applying for the open role with their CVs (a PDF, a text file), one for a role there isn't, a recruiter.
  hiring: () => [
    {
      from: "ana@mail.example",
      fromName: "Ana Petrova",
      subject: "Application: Backend developer",
      text: "Hello,\nmy application for the role, my CV attached.\nname: Ana Petrova\nrole: Backend developer\nsummary: Six years of Node.js and PostgreSQL",
      hoursAgo: 20,
      attachments: [
        { filename: "Ana Petrova CV.pdf", contentType: "application/pdf", content: pdfWithText("Ana Petrova. Node.js. score 88") },
      ],
    },
    {
      from: "bo@mail.example",
      fromName: "Bo Lin",
      subject: "Backend developer application",
      text: "Hi,\nmy application, CV attached.\nname: Bo Lin\nrole: Backend developer\nsummary: Two years of PHP",
      hoursAgo: 15,
      attachments: [{ filename: "cv.txt", contentType: "text/plain", content: Buffer.from("Bo Lin. PHP and some Node.js. score 55") }],
    },
    {
      from: "cy@mail.example",
      fromName: "Cy Moss",
      subject: "Office manager",
      text: "Hello,\nmy application for an office manager role.\nname: Cy Moss\nrole: Office manager\nsummary: Ten years running offices",
      hoursAgo: 10,
    },
    {
      from: "talent@agency.example",
      fromName: "Talent Agency",
      subject: "Great candidates for you",
      text: "We have developers ready to start.",
      hoursAgo: 5,
    },
  ],
  // Job Search: an employer inviting to an interview, another's automatic answer, a job alert.
  jobs: () => [
    {
      from: "talent@novaapps.example",
      fromName: "Nova Apps",
      subject: "Your application: Senior Node.js engineer",
      text: "Hello,\nthanks for your application; we'd like to invite you to an interview next week.\njob: https://jobs.example.com/p/1\noutcome: interview\nreason: They invite me to an interview next week",
      hoursAgo: 3,
    },
    {
      from: "noreply@brightlabs.example",
      fromName: "Bright Labs",
      subject: "We received your application",
      text: "Thank you, we received your application.\njob: https://jobs.example.com/p/2\noutcome: none\nreason: An automatic confirmation",
      hoursAgo: 2,
    },
    { from: "alerts@jobs.example.com", subject: "New jobs for you", text: "Ten new jobs match your profile.", hoursAgo: 1 },
  ],
  // Newsletter: a link forwarded with #link, a reply asking to stop, an Unsubscribe button's email, a bounce, an offer.
  news: () => [
    {
      from: "me@mail.example",
      subject: "Fwd: A guide to Postgres indexes #link",
      text: "Worth a read: https://blog.example/postgres-indexes\nGood examples.",
      hoursAgo: 30,
    },
    {
      from: "ben@mail.example",
      fromName: "Ben",
      subject: "Re: Weekly links",
      text: "Unsubscribe\n\nThanks for the links so far.",
      hoursAgo: 20,
      inReplyTo: "<issue-1@me.example>",
      references: ["<issue-1@me.example>"],
    },
    { from: "dan@mail.example", subject: "unsubscribe", text: "", hoursAgo: 15 },
    {
      from: "mailer-daemon@mail.example",
      subject: "Undelivered Mail Returned to Sender",
      text: "Delivery to cat@mail.example failed: no such user.",
      hoursAgo: 10,
      bounce: { recipient: "cat@mail.example", status: "5.1.1", permanent: true },
    },
    { from: "deals@shop.example", subject: "Weekly picks", text: "New arrivals: https://shop.example/new", hoursAgo: 5 },
  ],
  // Trips: a flight and a hotel booked, an offer; next read, the hotel cancelled.
  trips: () => {
    const hotel = (status: string) =>
      `reference: HA-778\ntitle: Hotel Avenida\nkind: hotel\nprovider: Hotel Avenida\nstart: ${date(10)}T15:00\nend: ${date(14)}T11:00\nplace: Avenida 12 Lisbon\nprice: 420.00\ncurrency: EUR\nstatus: ${status}\ntrip: Lisbon in spring`;
    return [
      {
        from: "booking@skyair.example",
        fromName: "Sky Air",
        subject: "Your booking ABC123",
        text: `Thank you for your booking.\nreference: ABC123\ntitle: Flight SOF → LIS\nkind: flight\nprovider: Sky Air\nstart: ${date(10)}T07:30\nend: ${date(10)}T10:15\nplace: Sofia → Lisbon\nprice: 180.50\ncurrency: EUR\nstatus: booked\ntrip: Lisbon in spring`,
        hoursAgo: 30,
      },
      {
        from: "stay@avenida.example",
        fromName: "Hotel Avenida",
        subject: "Booking confirmed: Hotel Avenida",
        text: `Your booking is confirmed.\n${hotel("booked")}`,
        hoursAgo: 20,
      },
      { from: "deals@travel.example", subject: "Weekend deals", text: "Book now: city breaks from 99 EUR.", hoursAgo: 10 },
      {
        from: "stay@avenida.example",
        fromName: "Hotel Avenida",
        subject: "Booking cancelled: Hotel Avenida",
        text: `Your booking is cancelled, as you asked.\n${hotel("cancelled")}`,
        hoursAgo: 1,
        read: 2,
      },
    ];
  },
  // M85-T1: Support desk: a question and a problem from customers, a newsletter, and a no-reply notice (it can't be
  // answered, so it is never kept).
  support: () => [
    {
      from: "hana@customer.example",
      fromName: "Hana Berg",
      subject: "Exporting my data",
      text: "Hi support,\nhow do I export my data? A quick question about the settings.",
      hoursAgo: 5,
    },
    {
      from: "ivan@customer.example",
      fromName: "Ivan Kos",
      subject: "Upload fails",
      text: "Hello support,\nthe upload fails every time since yesterday. A real problem for us.",
      hoursAgo: 4,
    },
    { from: "news@tools.example", subject: "This month's tools", text: "New tools for your team.", hoursAgo: 3 },
    { from: "noreply@billing.example", subject: "Your support plan renews", text: "Your support plan renews next week.", hoursAgo: 2 },
  ],
  // M85-T2: Spending: the bank's card payments (one the same as the test's /spent 12.50 groceries), and an offer.
  spending: () => {
    const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 16);
    const paid = (amount: string, merchant: string, hours: number) => ({
      from: "cards@bank.example",
      fromName: "Example Bank",
      subject: "Card payment",
      text: `A card payment was made.\namount: ${amount}\ncurrency: EUR\nmerchant: ${merchant}\npaid_at: ${at(hours)}`,
      hoursAgo: hours,
    });
    return [
      paid("12.50", "Fresh Market", 1),
      paid("60.00", "Metro transport card", 2),
      { from: "offers@bank.example", subject: "A new credit card", text: "A card with cashback, just for you.", hoursAgo: 3 },
    ];
  },
  // Meetings: two people asking to meet, and a newsletter.
  meetings: () => [
    {
      from: "eva@partner.example",
      fromName: "Eva Stone",
      subject: "Could we meet?",
      text: "Hi,\nI'd like a meeting about the next project. When are you free?",
      hoursAgo: 5,
    },
    {
      from: "finn@client.example",
      fromName: "Finn Gray",
      subject: "A short call",
      text: "Hello,\ncould we have a meeting this week?",
      hoursAgo: 4,
    },
    { from: "news@events.example", subject: "This month's events", text: "Talks and workshops near you.", hoursAgo: 3 },
  ],
  // Subscriptions: a monthly one's receipt, a yearly one, a trial and a newsletter; next read, the monthly one dearer.
  subscriptions: () => [
    {
      from: "billing@streamio.example",
      fromName: "Streamio",
      subject: "Your Streamio receipt",
      text: `Thanks for your subscription.\nservice: Streamio\nplan: Premium\nprice: 9.99\ncurrency: EUR\nperiod: monthly\nlast_charged: ${date(-2)}\nnext_renewal: ${date(28)}\nstatus: active`,
      hoursAgo: 48,
    },
    {
      from: "hello@cloudbox.example",
      fromName: "CloudBox",
      subject: "CloudBox renewed",
      text: `Your yearly subscription is renewed.\nservice: CloudBox\nplan: Family\nprice: 120.00\ncurrency: EUR\nperiod: yearly\nnext_renewal: ${date(30)}\nstatus: active`,
      hoursAgo: 30,
    },
    {
      from: "team@tunebox.example",
      fromName: "TuneBox",
      subject: "Your TuneBox trial has started",
      text: `Your subscription trial has started.\nservice: TuneBox\nplan: Solo\nprice: 5.99\ncurrency: EUR\nperiod: monthly\ntrial_ends: ${date(5)}\nstatus: trial`,
      hoursAgo: 20,
    },
    { from: "digest@news.example", subject: "Your weekly digest", text: "Five stories worth reading.", hoursAgo: 10 },
    {
      from: "billing@streamio.example",
      fromName: "Streamio",
      subject: "Streamio's new price",
      text: "Your subscription's price changes.\nservice: Streamio\nplan: Premium\nprice: 12.99\ncurrency: EUR\nperiod: monthly\nstatus: active",
      hoursAgo: 1,
      read: 2,
    },
  ],
  // Orders: an order's confirmation (with a newsletter), then its shipping notice, then its delivery, a read each.
  orders: () => {
    const order = "number: 5512\nshop: Run Shop\nitems: Running shoes and 2 T-shirts\ntotal: 89.90\ncurrency: EUR";
    const from = { from: "orders@mail.runshop.example", fromName: "Run Shop" };
    return [
      {
        ...from,
        subject: "Your order 5512",
        text: `Thanks for your order!\n${order}\nordered: ${date(-3)}\nstatus: ordered`,
        hoursAgo: 70,
      },
      { from: "news@runshop.example", subject: "Weekly picks", text: "New arrivals for the winter.", hoursAgo: 60 },
      {
        ...from,
        subject: "Order 5512 is on its way",
        text: `${order}\nstatus: shipped\ntracking: AB123\ntracking_url: https://track.example/AB123`,
        hoursAgo: 40,
        read: 2,
      },
      { ...from, subject: "Order 5512 delivered", text: `${order}\nstatus: delivered`, hoursAgo: 2, read: 3 },
    ];
  },
};

/** What an App's account sent before the test, its Sent folder (what the test sends is added); a day ago is a day and an hour. */
const SENT_FOLDERS: Record<string, () => { to: string; subject: string; body: string; messageId: string; daysAgo: number }[]> = {
  // Follow-ups: two emails nobody answered, one answered, one too recent to nudge, one to a no-reply address.
  follow: () => [
    {
      to: "ana@agency.example",
      subject: "Proposal for the new website",
      body: "Hi Ana,\nhere is my proposal.",
      messageId: "<proposal@me.example>",
      daysAgo: 8,
    },
    {
      to: "carl@studio.example",
      subject: "Notes from our call",
      body: "Hi Carl,\nmy notes from the call.",
      messageId: "<notes@me.example>",
      daysAgo: 7,
    },
    {
      to: "bob@shop.example",
      subject: "Invoice 42",
      body: "Hi Bob,\ninvoice 42 attached.",
      messageId: "<invoice42@me.example>",
      daysAgo: 10,
    },
    {
      to: "dana@lab.example",
      subject: "Lunch on Friday?",
      body: "Hi Dana,\nlunch on Friday?",
      messageId: "<lunch@me.example>",
      daysAgo: 2,
    },
    { to: "noreply@service.example", subject: "Re: Your ticket", body: "Thanks, any news?", messageId: "<ticket@me.example>", daysAgo: 9 },
  ],
  // M85-T1: Support desk: an answer sent four days ago that its customer never replied to.
  support: () => [
    {
      to: "jon@customer.example",
      subject: "Re: Password reset",
      body: "Hi Jon,\nthe reset link is on the sign-in page.",
      messageId: "<reset-answer@support.example>",
      daysAgo: 4,
    },
  ],
};

/** A reply's subject, as mail clients write it: "Re: " once. */
const re = (subject: string) => (/^re:/i.test(subject) ? subject : `Re: ${subject}`);

/** Answers to what is sent from an App's inbox, by the address it went to. */
const REPLIES: Record<string, Record<string, (mail: { subject: string }) => Omit<Letter, "hoursAgo" | "from">>> = {
  // Meetings: Eva picks a time; Finn answers without one.
  meetings: {
    "eva@partner.example": (mail) => ({
      fromName: "Eva Stone",
      subject: re(mail.subject),
      text: `Great, let's do it.\nstart: ${date(7)}T10:00`,
    }),
    "finn@client.example": (mail) => ({
      fromName: "Finn Gray",
      subject: re(mail.subject),
      text: "Thanks! Let me check my calendar and come back to you.",
    }),
  },
  // M85-T1: Support desk: Hana answers the reply with one more question.
  support: {
    "hana@customer.example": (mail) => ({
      fromName: "Hana Berg",
      subject: re(mail.subject),
      text: "Thanks! One more question: can it be a spreadsheet?",
    }),
  },
  // Quotes: two of the three suppliers answer a request for a quote.
  quotes: {
    "print@cards.example": (mail) => ({
      fromName: "Cards Print",
      subject: re(mail.subject),
      text: `Hello,\nhere is our quote.\nprice: 120.00\ncurrency: EUR\ndelivery_date: ${date(5)}\nterms: Half upfront and the rest on delivery`,
    }),
    "sales@press.example": (mail) => ({
      fromName: "Press House",
      subject: re(mail.subject),
      text: `Dear customer,\nour offer:\nprice: 95.50\ncurrency: EUR\ndelivery_date: ${date(8)}\nterms: Payment within 30 days`,
    }),
  },
};

interface Sent {
  to: string;
  subject: string;
  body: string;
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  at: Date;
}

type Who = { userId: string; account?: string | null };
type Db = { emailAccount: unknown };

export function testMailConnector(db: Db) {
  const sent = new Map<string, Sent[]>();
  /** The last read each inbox has come to: a later one's letters aren't there yet. */
  const arrived = new Map<string, number>();
  /** The replies each inbox has had to what was sent from it. */
  const replies = new Map<string, Letter[]>();
  let sentCount = 0;

  async function addressOf(who: Who): Promise<{ address: string; emailAccountId: string }> {
    const owner = { userId: who.userId };
    const select = { select: { address: true, emailAccountId: true } } as const;
    const account = who.account
      ? await emailAccounts.tryGet(db as never, owner, who.account, select)
      : await emailAccounts.tryDefault(db as never, owner, select);
    if (!account) throw new Error("No email account yet: add one in Settings → Email accounts");
    return account;
  }

  function letters(address: string): Letter[] {
    return [...(INBOXES[address.split("-")[0]]?.() ?? []), ...(replies.get(address) ?? [])];
  }

  function inbox(address: string, account: string): (EmailMessage & { read: number })[] {
    return letters(address).map((letter, i) => ({ ...message(letter, i + 1, address, account), read: letter.read ?? 1 }));
  }

  /** The messages that have come so far, as a mailbox shows them. */
  function come(address: string, account: string): EmailMessage[] {
    const last = arrived.get(address) ?? 1;
    return inbox(address, account)
      .filter((m) => m.read <= last)
      .map(({ read: _read, ...m }) => m);
  }

  function message(letter: Letter, uid: number, address: string, account: string): EmailMessage {
    const messageId = letter.messageId ?? `<${uid}.${address.split("@")[0]}@mail.example>`;
    const references = letter.references ?? [];
    return {
      uid,
      messageId,
      threadId: references[0] ?? letter.inReplyTo ?? messageId,
      inReplyTo: letter.inReplyTo ?? null,
      references,
      from: letter.from,
      fromName: letter.fromName ?? null,
      replyTo: letter.from,
      to: [address],
      cc: [],
      subject: letter.subject,
      date: new Date(Date.now() - letter.hoursAgo * 3_600_000).toISOString(),
      text: letter.text,
      attachments: (letter.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.content.length })),
      account,
      bounce: letter.bounce ?? null,
    };
  }

  function sentMessages(address: string, account: string): EmailMessage[] {
    const before = (SENT_FOLDERS[address.split("-")[0]]?.() ?? []).map(({ daysAgo, ...mail }) => ({
      ...mail,
      at: new Date(Date.now() - daysAgo * DAY - 3_600_000),
    }));
    return [...before, ...(sent.get(address) ?? [])].map((mail: Omit<Sent, "messageId"> & { messageId: string }, i) => ({
      uid: 10_000 + i,
      messageId: mail.messageId,
      threadId: mail.references?.[0] ?? mail.inReplyTo ?? mail.messageId,
      inReplyTo: mail.inReplyTo ?? null,
      references: mail.references ?? [],
      from: address,
      fromName: null,
      replyTo: address,
      to: [mail.to],
      cc: [],
      subject: mail.subject,
      date: mail.at.toISOString(),
      text: mail.body,
      attachments: [],
      account,
      bounce: null,
    }));
  }

  return {
    async fetch(who: Who, request: { after: { lastUid: number } | null; since: Date; limit: number }) {
      const { address, emailAccountId } = await addressOf(who);
      const unread = inbox(address, emailAccountId).filter((m) => m.uid > (request.after?.lastUid ?? 0));
      // What has come by this read: the next read's letters.
      const next = Math.min(...unread.map((m) => m.read));
      if (unread.length > 0) arrived.set(address, Math.max(arrived.get(address) ?? 1, next));
      const messages = unread
        .filter((m) => m.read === next && new Date(m.date) >= request.since)
        .slice(0, request.limit)
        .map(({ read: _read, ...m }) => m);
      const lastUid = messages.at(-1)?.uid ?? request.after?.lastUid ?? 0;
      return { account: emailAccountId, messages, position: { uidValidity: 1n, lastUid } };
    },
    async recent(who: Who, request: { mailbox: string; since: Date; limit: number }) {
      const { address, emailAccountId } = await addressOf(who);
      const all = request.mailbox === "\\Sent" ? sentMessages(address, emailAccountId) : come(address, emailAccountId);
      return all.filter((m) => new Date(m.date) >= request.since).slice(-request.limit);
    },
    async attachments(who: Who, request: { uid: number }) {
      const { address } = await addressOf(who);
      const letter = letters(address)[request.uid - 1];
      return (letter?.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content }));
    },
    async thread(who: Who, messageIds: string[]) {
      const { address, emailAccountId } = await addressOf(who);
      const theirs = come(address, emailAccountId).map((message) => ({ message, mine: false }));
      const mine = sentMessages(address, emailAccountId).map((message) => ({ message, mine: true }));
      return [...theirs, ...mine]
        .filter((m) => messageIds.includes(m.message.messageId))
        .sort((a, b) => a.message.date.localeCompare(b.message.date));
    },
    async send(who: Who, mail: { to: string; subject: string; body: string; inReplyTo?: string; references?: string[] }) {
      const { address } = await addressOf(who);
      if (mail.to.toLowerCase() === address.toLowerCase()) throw new Error("Not sent: that is your own address");
      const messageId = `<sent-${++sentCount}.${address.split("@")[0]}@mail.example>`;
      sent.set(address, [...(sent.get(address) ?? []), { ...mail, messageId, at: new Date() }]);
      const answer = REPLIES[address.split("-")[0]]?.[mail.to.toLowerCase()]?.(mail);
      if (answer) {
        const thread = [...(mail.references ?? []), messageId];
        const reply = {
          ...answer,
          from: mail.to,
          hoursAgo: 0,
          inReplyTo: messageId,
          references: thread,
          read: (arrived.get(address) ?? 1) + 1,
        };
        replies.set(address, [...(replies.get(address) ?? []), reply]);
      }
      return { messageId, accepted: [mail.to], from: address };
    },
  };
}
