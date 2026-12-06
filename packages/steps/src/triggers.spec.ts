import { TRIGGER_EVENTS, type Trigger } from "@realentity/storm-shared";
import { exampleTriggerData, triggerDataSchema } from "./triggers";

describe("example trigger data for dry runs", () => {
  const triggers: Trigger[] = [
    { on: "run.finished", pipeline: "Job discovery" },
    { on: "recipe.broken", site: "dev.bg" },
    { on: "email.classified", label: ["interview"] },
    { on: "flow.later" },
    { on: "entity.changed", type: "Job", field: "salary" },
    { on: "entity.action", type: "Job" },
    { on: "telegram.command", command: "task" },
    { webhook: "token" },
  ];

  it("has an example for every event, valid against the event's schema", () => {
    expect(triggers.filter((t) => typeof t === "object" && "on" in t).map((t) => (t as { on: string }).on).sort()).toEqual([...TRIGGER_EVENTS].sort());
    for (const trigger of triggers) {
      const schema = triggerDataSchema(trigger)!;
      expect(schema.safeParse(exampleTriggerData(trigger)).error).toBeUndefined();
    }
  });

  it("follows the trigger's own filters, and has none for manual or scheduled pipelines", () => {
    expect(exampleTriggerData({ on: "email.classified", label: ["interview"] })).toMatchObject({ label: "interview" });
    expect(exampleTriggerData({ on: "run.finished", pipeline: "Job discovery" })).toMatchObject({ pipeline: "Job discovery" });
    expect(exampleTriggerData("manual")).toBeNull();
    expect(exampleTriggerData({ schedule: "0 8 * * *", tz: "Europe/Sofia" })).toBeNull();
  });

  // Try with what is real: its last event, a start scheduled for it, an item of the type it watches
  describe("with what is real", () => {
    const TRIPS = [
      "title: Trips",
      "types:",
      "  Trip:",
      "    key: name",
      "    stages: { field: status, initial: planned, states: [planned, booked], moves: [{ from: planned, to: [booked], by: [me] }] }",
      "    fields:",
      "      name: { type: text, required: true }",
      "      destination: { type: text }",
      "      notes: { type: longtext, mine: true }",
    ].join("\n");
    const trip = { app: "Trips", appSource: TRIPS, type: "Trip", key: "Lisbon", value: { name: "Lisbon", destination: "Lisbon" }, mine: { notes: "window seat" }, stage: "booked" };

    it("an entity trigger gets the item, its fields of mine and its stage, valid against the event's schema", () => {
      const changed = exampleTriggerData({ on: "entity.changed", type: "Trip" }, { entity: trip });
      expect(changed).toEqual({
        app: "Trips",
        type: "Trip",
        key: "Lisbon",
        item: { name: "Lisbon", destination: "Lisbon", notes: "window seat", status: "booked" },
        before: null,
        changed: ["name", "destination", "status", "notes"],
        by: "me",
        stage: null,
      });
      expect(triggerDataSchema({ on: "entity.changed", type: "Trip" })!.safeParse(changed).error).toBeUndefined();
      expect(exampleTriggerData({ on: "entity.changed", type: "Trip", field: "destination", stage: "booked" }, { entity: trip })).toMatchObject({
        changed: ["destination"],
        stage: { from: null, to: "booked" },
      });
      const action = exampleTriggerData({ on: "entity.action", type: "Trip" }, { entity: trip });
      expect(action).toMatchObject({ key: "Lisbon", item: { destination: "Lisbon" }, action: "Example" });
      expect(triggerDataSchema({ on: "entity.action", type: "Trip" })!.safeParse(action).error).toBeUndefined();
      // An item of another type isn't the one it watches: the example.
      expect(exampleTriggerData({ on: "entity.changed", type: "Booking" }, { entity: trip })).toMatchObject({ key: "example", item: {} });
    });

    it("flow.later gets the data a start was scheduled with", () => {
      const fireAt = new Date("2026-12-01T09:00:00Z");
      const later = exampleTriggerData({ on: "flow.later" }, { scheduled: { data: { trip: { destination: "Lisbon" } }, key: "Lisbon", fireAt, scheduledByRunId: null } });
      expect(later).toEqual({ data: { trip: { destination: "Lisbon" } }, key: "Lisbon", scheduledAt: "2026-12-01T09:00:00.000Z", scheduledByRunId: null });
      expect(triggerDataSchema({ on: "flow.later" })!.safeParse(later).error).toBeUndefined();
    });

    it("the last real event comes first, while it has the trigger's shape", () => {
      const last = { label: "interview", reason: "an invite", message: { subject: "Hello" } };
      const email = exampleTriggerData({ on: "email.classified", label: ["interview"] }, { last });
      // Not an email.classified event (the message isn't one): the example instead.
      expect(email).toMatchObject({ message: { subject: "An example email" } });
      const real = exampleTriggerData({ on: "email.classified", label: ["interview"] });
      expect(exampleTriggerData({ on: "email.classified", label: ["interview"] }, { last: real! })).toBe(real);
      const body = { body: { order: 7 }, event: "paid", receivedAt: "2026-11-28T10:00:00.000Z" };
      expect(exampleTriggerData({ webhook: "token" }, { last: body })).toBe(body);
      expect(exampleTriggerData({ on: "flow.later" }, { last: { data: { trip: 1 }, key: null, scheduledAt: "x", scheduledByRunId: null }, entity: trip })).toMatchObject({ data: { trip: 1 } });
    });
  });
});
