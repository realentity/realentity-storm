import { defaultCatalog } from "@realentity/storm-steps";
import { GoogleNeedsMe, type GoogleConnection } from "../google/google-connection";
import { NO_ATTENTION, type StepContext } from "../runner/step-executor";
import { CalendarCreateStep, CalendarFindStep } from "./calendar-steps";

const catalog = defaultCatalog();
/** Inputs as the runner passes them: validated, defaults applied. */
const input = (type: string, raw: Record<string, unknown>) => catalog.get(type)!.input.parse(raw);
const output = (type: string, value: unknown) => catalog.get(type)!.output.parse(value);

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
}

/** Answers each call with the next answer (status 200 unless given); records what was asked. */
function fakeGoogle(...answers: unknown[]) {
  const calls: Call[] = [];
  const google = {
    call: (_who: unknown, method: string, path: string, query: Record<string, string> = {}, body?: Record<string, unknown>) => {
      calls.push({ method, path, query, body });
      const next = answers.shift();
      if (typeof next === "function") return Promise.resolve().then(next as () => never);
      const { status = 200, ...rest } = (next ?? {}) as { status?: number; body?: unknown };
      return Promise.resolve({ status, body: rest.body ?? {} });
    },
  } as unknown as GoogleConnection;
  return { google, calls };
}

function context(): StepContext & { needed: { reason: string; url?: string; options?: unknown }[] } {
  const needed: { reason: string; url?: string; options?: unknown }[] = [];
  return {
    runId: "r",
    userId: "u",
    pipelineId: "p",
    stepId: "s",
    stepKey: "k",
    itemIndex: null,
    dryRun: false,
    needed,
    recordUsage: () => undefined,
    attention: {
      ...NO_ATTENTION,
      needMe: (reason, url, options) => {
        needed.push({ reason, url, options });
        return Promise.resolve();
      },
    },
  };
}

const refused = () => {
  throw new GoogleNeedsMe("Google refused the connection");
};

// M73-T3: the steps against a fake Google, for what the integration tests don't reach.
describe("calendar.find", () => {
  const find = async (raw: Record<string, unknown>, ...answers: unknown[]) => {
    const fake = fakeGoogle(...answers);
    const result = await new CalendarFindStep({ google: fake.google }).execute(input("calendar.find", raw), context());
    return {
      result: output("calendar.find", result) as { events: Record<string, unknown>[]; count: number; none: boolean },
      calls: fake.calls,
    };
  };

  it("from now, for durationMinutes, else a week; a query and a calendar are passed on", async () => {
    const before = Date.now();
    const { calls } = await find({ durationMinutes: 90, query: "dentist", calendar: " team@group.calendar.google.com ", timeZone: "UTC" });
    const { timeMin, timeMax, q } = calls[0].query;
    expect(Date.parse(timeMin)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(timeMax) - Date.parse(timeMin)).toBe(90 * 60_000);
    expect(q).toBe("dentist");
    expect(calls[0].path).toBe(`/calendars/${encodeURIComponent("team@group.calendar.google.com")}/events`);

    const week = (await find({ timeZone: "UTC" })).calls[0];
    expect(Date.parse(week.query.timeMax) - Date.parse(week.query.timeMin)).toBe(7 * 86_400_000);
    expect(week.query).not.toHaveProperty("q");
    expect(week.path).toBe("/calendars/primary/events");

    const between = (await find({ from: "2026-12-21T09:00", to: "2026-12-21T17:00", timeZone: "Europe/Sofia" })).calls[0];
    expect(between.query).toMatchObject({ timeMin: "2026-12-21T07:00:00.000Z", timeMax: "2026-12-21T15:00:00.000Z" });
  });

  it("an event with little in it, an all-day one, a Meet link from the conference; a cancelled one left out; no items, none", async () => {
    const { result } = await find(
      { timeZone: "UTC" },
      {
        body: {
          items: [
            { id: "bare" },
            {
              id: "day",
              summary: "Holiday",
              start: { date: "2026-12-24" },
              end: { date: "2026-12-25" },
              description: "x".repeat(2_500),
              attendees: [{ email: "guest@example.com" }, {}],
              organizer: { email: "boss@example.com" },
              iCalUID: "day@example.com",
              conferenceData: {
                entryPoints: [
                  { entryPointType: "phone", uri: "tel:1" },
                  { entryPointType: "video", uri: "https://meet.example/abc" },
                ],
              },
            },
            { id: "gone", status: "cancelled" },
          ],
        },
      },
    );
    expect(result.count).toBe(2);
    expect(result.events[0]).toEqual({
      id: "bare",
      title: "(no title)",
      start: null,
      end: null,
      allDay: false,
      location: null,
      description: null,
      link: null,
      meetLink: null,
      attendees: [],
      organizer: null,
      iCalUID: null,
    });
    expect(result.events[1]).toMatchObject({
      start: "2026-12-24",
      end: "2026-12-25",
      allDay: true,
      organizer: "boss@example.com",
      iCalUID: "day@example.com",
      meetLink: "https://meet.example/abc",
    });
    expect(result.events[1].description).toHaveLength(2_000);
    expect(result.events[1].attendees).toStrictEqual(["guest@example.com"]);

    expect((await find({ timeZone: "UTC" }, { body: {} })).result).toEqual({ events: [], count: 0, none: true });
  });

  it("a refused connection waits for the user once, without a button when there is no app address; refused again, it fails", async () => {
    const fake = fakeGoogle(refused, refused);
    const ctx = context();
    await expect(new CalendarFindStep({ google: fake.google }).execute(input("calendar.find", { timeZone: "UTC" }), ctx)).rejects.toThrow(
      GoogleNeedsMe,
    );
    expect(ctx.needed).toEqual([
      {
        reason: expect.stringMatching(/^Google refused the connection: reconnect it/) as unknown,
        url: undefined,
        options: { waitsFor: "google" },
      },
    ]);
  });

  it("another error fails the step without waiting", async () => {
    const ctx = context();
    const fake = fakeGoogle(() => {
      throw new Error("Google Calendar answered 500");
    });
    await expect(new CalendarFindStep({ google: fake.google }).execute(input("calendar.find", { timeZone: "UTC" }), ctx)).rejects.toThrow(
      "answered 500",
    );
    expect(ctx.needed).toEqual([]);
  });
});

describe("calendar.create", () => {
  const raw = { title: "Dentist", start: "2026-12-21T10:00", timeZone: "Europe/Sofia" };
  const create = async (more: Record<string, unknown>, ...answers: unknown[]) => {
    const fake = fakeGoogle(...answers);
    const result = await new CalendarCreateStep({ google: fake.google }).execute(input("calendar.create", { ...raw, ...more }), context());
    return { result: output("calendar.create", result), calls: fake.calls };
  };

  it("with an end, a description, a location and Meet: all sent; without guests, no invitations", async () => {
    const { calls, result } = await create(
      { end: "2026-12-21T10:30", description: "Bring the card", location: "Clinic", meet: true },
      { body: { items: [] } },
      { body: { id: "e1", htmlLink: "https://calendar.example/e1", hangoutLink: "https://meet.example/e1" } },
    );
    // What is there already is looked for a minute either side of the start.
    expect(calls[0].query).toMatchObject({ timeMin: "2026-12-21T07:59:00.000Z", timeMax: "2026-12-21T08:01:00.000Z" });
    const post = calls[1];
    expect(post.method).toBe("POST");
    expect(post.query).toEqual({ sendUpdates: "none", conferenceDataVersion: "1" });
    expect(post.body).toMatchObject({
      summary: "Dentist",
      description: "Bring the card",
      location: "Clinic",
      start: { dateTime: "2026-12-21T08:00:00.000Z", timeZone: "Europe/Sofia" },
      end: { dateTime: "2026-12-21T08:30:00.000Z", timeZone: "Europe/Sofia" },
      conferenceData: { createRequest: { requestId: post.body!.id, conferenceSolutionKey: { type: "hangoutsMeet" } } },
    });
    expect(post.body).not.toHaveProperty("attendees");
    expect(result).toEqual({
      created: true,
      eventId: "e1",
      link: "https://calendar.example/e1",
      meetLink: "https://meet.example/e1",
      invited: [],
    });
  });

  it("guests get Google's invitation, and are said to be invited", async () => {
    const { calls, result } = await create({ attendees: ["guest@example.com"] }, { body: { items: [] } }, { body: { id: "e4" } });
    expect(calls[1].query).toEqual({ sendUpdates: "all" });
    expect(result).toMatchObject({ created: true, invited: ["guest@example.com"] });
  });

  it("guests without sendInvites get no invitation; no Meet, no conference", async () => {
    const { calls, result } = await create(
      { attendees: ["guest@example.com"], sendInvites: false },
      { body: { items: [] } },
      { body: { id: "e2" } },
    );
    expect(calls[1].query).toEqual({ sendUpdates: "none" });
    expect(calls[1].body).toMatchObject({ attendees: [{ email: "guest@example.com" }] });
    expect(calls[1].body).not.toHaveProperty("conferenceData");
    expect(calls[1].body).not.toHaveProperty("description");
    expect(result).toMatchObject({ created: true, link: "", meetLink: null, invited: [] });
  });

  it("an end before the start, or at it, is refused before Google is asked", async () => {
    const fake = fakeGoogle();
    const step = new CalendarCreateStep({ google: fake.google });
    await expect(step.execute(input("calendar.create", { ...raw, end: "2026-12-21T09:00" }), context())).rejects.toThrow(
      /ends \(2026-12-21T07:00:00.000Z\) before it starts/,
    );
    await expect(step.execute(input("calendar.create", { ...raw, end: "2026-12-21T10:00" }), context())).rejects.toThrow(
      /before it starts/,
    );
    expect(fake.calls).toEqual([]);
  });

  it("the same title at the same start isn't created again; one without a title, a start or at another time doesn't count", async () => {
    const { calls, result } = await create(
      { title: " dentist " },
      {
        body: {
          items: [
            { id: "untitled", start: { dateTime: "2026-12-21T08:00:00Z" } },
            { id: "nostart", summary: "Dentist" },
            { id: "allday", summary: "Dentist", start: { date: "2026-12-21" } },
            { id: "there", summary: "DENTIST", start: { dateTime: "2026-12-21T10:00:00+02:00" } },
          ],
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ created: false, eventId: "there", invited: [] });
  });

  it("a 409 is the event this step created before: it is read back by its id", async () => {
    const { calls, result } = await create(
      {},
      { body: { items: [] } },
      { status: 409, body: {} },
      { body: { id: "again", htmlLink: "https://calendar.example/again" } },
    );
    const id = calls[1].body!.id as string;
    expect(id).toMatch(/^storm[0-9a-f]{40}$/);
    expect(calls[2]).toMatchObject({ method: "GET", path: `/calendars/primary/events/${id}` });
    expect(result).toMatchObject({ created: true, eventId: "again" });
  });

  it("a refused connection waits with a Reconnect button to the app's Settings, and goes on", async () => {
    const fake = fakeGoogle(refused, { body: { items: [] } }, { body: { id: "e3" } });
    const ctx = context();
    const result = await new CalendarCreateStep({ google: fake.google, appOrigin: "https://storm.example" }).execute(
      input("calendar.create", raw),
      ctx,
    );
    expect(ctx.needed).toEqual([
      {
        reason: expect.stringContaining("reconnect it in Settings") as unknown,
        url: "https://storm.example/settings#google",
        options: { waitsFor: "google", button: { text: "Reconnect Google Calendar", url: "https://storm.example/settings#google" } },
      },
    ]);
    expect(result).toMatchObject({ created: true, eventId: "e3" });
  });
});
