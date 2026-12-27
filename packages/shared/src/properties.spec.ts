import * as fc from "fast-check";
import { canonicalJson } from "./canonical-json";
import { matches } from "./conditions";
import { hostMatches } from "./credentials";
import { PipelinePolicySchema } from "./pipeline";
import { blankSecrets } from "./read-failure";
import { acronymFromTitle, acronymProblem, freeAcronym } from "./storm-signature";

// M73-T4: what holds for any input, checked on generated ones (fast-check); a failure names the smallest it found.

/** The same value with every object's keys in the opposite order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reversed(v)]),
    );
  return value;
}

describe("canonicalJson, for any JSON", () => {
  it("is the same text whatever the order of the keys", () => {
    fc.assert(fc.property(fc.jsonValue(), (value) => canonicalJson(reversed(value)) === canonicalJson(value)));
  });

  it("reads back as the same value", () => {
    fc.assert(fc.property(fc.jsonValue(), (value) => canonicalJson(JSON.parse(canonicalJson(value))) === canonicalJson(value)));
  });
});

describe("hostMatches, for any domain", () => {
  const label = fc.stringMatching(/^[a-z0-9]([a-z0-9-]{0,10}[a-z0-9])?$/);

  it("*.d takes every host under d, in any case and with a final dot, but never d itself", () => {
    fc.assert(
      fc.property(fc.domain(), label, (domain, sub) => {
        expect(hostMatches(`${sub}.${domain}`, [`*.${domain}`])).toBe(true);
        expect(hostMatches(`${sub}.${domain}.`.toUpperCase(), [`*.${domain}`])).toBe(true);
        expect(hostMatches(domain, [`*.${domain}`])).toBe(false);
      }),
    );
  });

  it("never a host that only ends with d's name (evilexample.com for *.example.com), nor a subdomain of an exact one", () => {
    fc.assert(
      fc.property(fc.domain(), label, (domain, sub) => {
        expect(hostMatches(`${sub}${domain}`, [`*.${domain}`])).toBe(false);
        expect(hostMatches(`${sub}.${domain}`, [domain])).toBe(false);
        expect(hostMatches(domain.toUpperCase(), [domain])).toBe(true);
      }),
    );
  });
});

describe("a pipeline's policy, for any recipient", () => {
  it("its recipients are kept in lowercase, as the policy guard compares them", () => {
    const email = fc.emailAddress().filter((e) => PipelinePolicySchema.safeParse({ allowedRecipients: [e] }).success);
    fc.assert(
      fc.property(email, fc.boolean(), (address, upper) => {
        const written = upper ? address.toUpperCase() : address;
        fc.pre(PipelinePolicySchema.safeParse({ allowedRecipients: [written] }).success);
        expect(PipelinePolicySchema.parse({ allowedRecipients: [written] }).allowedRecipients).toEqual([address.toLowerCase()]);
      }),
    );
  });
});

describe("acronyms, for any title", () => {
  // Any text, and titles of digits, letters and what separates them (one starting with a digit among them).
  const title = fc.oneof(
    fc.string({ unit: "binary", maxLength: 120 }),
    fc.string({ unit: fc.constantFrom(..."0123456789 -_.aBzЖé"), maxLength: 30 }),
  );

  it("one made from a title is an acronym, and made again from itself it is the same", () => {
    fc.assert(
      fc.property(title, (title) => {
        const acronym = acronymFromTitle(title);
        if (acronym === null) return;
        expect(acronymProblem(acronym)).toBeNull();
        expect(acronymFromTitle(acronym)).toBe(acronym);
      }),
    );
  });

  it("a free one is an acronym none has, the one wanted when it is free", () => {
    // Short ones, and ones at the most an acronym has, where a number added must not make it longer.
    const short = fc.stringMatching(/^[a-z][a-z0-9]{0,30}(_[a-z0-9]{1,30}){0,3}$/).filter((a) => a.length <= 64);
    const long = fc.tuple(fc.stringMatching(/^[a-z][a-z0-9]{31}$/), fc.stringMatching(/^[a-z0-9]{30,31}$/)).map(([a, b]) => `${a}_${b}`);
    const acronym = fc.oneof(short, long);
    fc.assert(
      fc.property(acronym, fc.array(fc.nat(12)), (wanted, numbers) => {
        // Taken: it, and some of its numbered ones.
        const taken = new Set([wanted, ...numbers.map((n) => `${wanted}_${n + 2}`)]);
        const free = freeAcronym(wanted, taken);
        expect(taken.has(free)).toBe(false);
        expect(acronymProblem(free)).toBeNull();
        expect(freeAcronym(wanted, new Set())).toBe(wanted);
      }),
    );
  });
});

describe("blankSecrets, for any text around a secret", () => {
  const secret = fc.stringMatching(/^[A-Za-z0-9]{12,32}$/);
  const around = fc.string({ maxLength: 40 });
  const shapes: ((s: string) => string)[] = [
    (s) => `postgres://storm:${s}@db.example.com:5432/storm`,
    (s) => `GET https://api.example.com/v1/items?apikey=${s}&page=2`,
    (s) => `https://api.example.com/x?access_token=${s}`,
    (s) => `Authorization: Bearer ${s}`,
    (s) => `{"authorization":"Basic ${s}"}`,
    (s) => `Host=db.example.com;Username=storm;Password=${s};Database=storm`,
    (s) => `DB_PASSWORD=${s}`,
  ];

  it("the secret never survives, in each shape it has", () => {
    fc.assert(
      fc.property(secret, fc.constantFrom(...shapes), around, around, (value, shape, before, after) => {
        expect(blankSecrets(`${before} ${shape(value)} ${after}`)).not.toContain(value);
      }),
    );
  });

  it("blanking twice changes nothing more", () => {
    fc.assert(fc.property(fc.string({ maxLength: 200 }), (text) => blankSecrets(blankSecrets(text)) === blankSecrets(text)));
  });
});

describe("conditions, for any values", () => {
  const value = fc.jsonValue();

  it("eq and neq, in and nin: always one or the other", () => {
    fc.assert(
      fc.property(value, value, fc.array(value, { maxLength: 5 }), (actual, other, list) => {
        expect(matches(actual, { op: "eq", value: other })).toBe(!matches(actual, { op: "neq", value: other }));
        expect(matches(actual, { op: "in", value: [...list, actual] })).toBe(true);
        expect(matches(actual, { op: "in", value: list })).toBe(!matches(actual, { op: "nin", value: list }));
      }),
    );
  });

  it("numbers and text: lt and gte, gt and lte, always one or the other", () => {
    const comparable = fc.oneof(
      fc.tuple(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.double({ noNaN: true, noDefaultInfinity: true })),
      fc.tuple(fc.string(), fc.string()),
    );
    fc.assert(
      fc.property(comparable, ([a, b]) => {
        expect(matches(a, { op: "lt", value: b })).toBe(!matches(a, { op: "gte", value: b }));
        expect(matches(a, { op: "gt", value: b })).toBe(!matches(a, { op: "lte", value: b }));
      }),
    );
  });
});
