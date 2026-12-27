import { createTestApp } from "./support/test-app";

const STOPS = ["SIGINT", "SIGTERM"] as const;
const CRASHES = ["SIGSEGV", "SIGILL", "SIGABRT", "SIGBUS", "SIGFPE", "SIGTRAP", "SIGQUIT", "SIGHUP", "SIGUSR2"] as const;

// M72-T7: the api shuts down on a stop, never on a crash's signal: caught, out of memory it hung as a container's first
// process instead of dying and being restarted.
describe("the signals the api shuts down on", () => {
  it("are a stop's (SIGINT, SIGTERM), never a crash's", async () => {
    const count = (signals: readonly string[]) => signals.map((s) => process.listenerCount(s));
    const before = { stops: count(STOPS), crashes: count(CRASHES) };
    const api = await createTestApp();
    try {
      expect(count(STOPS)).toEqual(before.stops.map((n) => n + 1));
      expect(count(CRASHES)).toEqual(before.crashes);
    } finally {
      await api.close();
    }
    expect(count(STOPS)).toEqual(before.stops);
  });
});
