import { declaredOnly, EntityFieldSchema, fieldValue, setAt } from "./app";
import { joinBundle } from "./bundle";
import { blankSecrets } from "./read-failure";

/** How long a call takes, in milliseconds. */
function timed(run: () => unknown): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}

// Before the 0.8.0 release (CodeQL): inputs crafted to make a regular expression slow stay fast, and a path never
// reaches an object's prototype
describe("inputs that would be slow, and paths to a prototype", () => {
  it("an email address is checked in linear time, and still read as one", () => {
    const email = EntityFieldSchema.parse({ type: "email" });
    expect(timed(() => fieldValue(email, `a@a.${"!.".repeat(50_000)}`))).toBeLessThan(500);
    expect(fieldValue(email, "Ana@Mail.Example.com")).toEqual({ ok: true, value: "ana@mail.example.com" });
    expect(fieldValue(email, "ana@example")).toMatchObject({ ok: false });
    expect(fieldValue(email, "ana@example..com")).toMatchObject({ ok: false });
  });

  it("a secret in a URL is blanked, and a long run of a scheme's letters is read once", () => {
    expect(timed(() => blankSecrets("a".repeat(50_000)))).toBeLessThan(500);
    expect(blankSecrets("postgres://storm:hunter2@db.example.com/storm")).toBe("postgres://storm:•••@db.example.com/storm");
  });

  it("joins an App's file with many trailing newlines quickly, one kept", () => {
    expect(timed(() => joinBundle([`title: A${"\n".repeat(50_000)}x`, "title: B\n\n\n"]))).toBeLessThan(500);
    expect(joinBundle(["title: A\n\n\n", "title: B"])).toBe("title: A\n---\ntitle: B");
  });

  it("never writes by a path through __proto__, constructor or prototype", () => {
    expect(declaredOnly({ a: 1 }, ["__proto__.polluted", "constructor.prototype.polluted", "a"])).toEqual({ a: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(() => setAt({}, "__proto__.polluted", true)).toThrow("isn't a field's path");
    const item: Record<string, unknown> = {};
    setAt(item, "company.name", "Acme");
    expect(item).toEqual({ company: { name: "Acme" } });
  });
});
