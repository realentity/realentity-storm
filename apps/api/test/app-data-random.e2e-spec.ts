import { KeyRing, openField, SealKeys, sealField } from "@realentity/storm-crypto";
import { ANY_OWNER, appTypes, createPrismaConnection, dataItems, type Prisma, type PrismaConnection } from "@realentity/storm-db";
import { sealedAt, type AppIssue, type DataActionPreview } from "@realentity/storm-shared";
import { HttpException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { AppDataActionsService } from "../src/apps/app-data-actions.service";
import { AppsService } from "../src/apps/apps.service";
import {
  ACTED_AT,
  type Action,
  type AppSpec,
  done,
  FileCopy,
  type FileRow,
  type ItemRow,
  type Json,
  lostBy,
  plain,
  refusedOutright,
  same,
  Sealed,
} from "./support/data-check";
import { exampleTypes, Random, RandomApps } from "./support/random-apps";
import { createTestApp, type TestApp } from "./support/test-app";
import { fieldIdOf, storedOf, typeIdOf } from "./support/type-ids";

/** How many Apps, each changed a few times; more with STORM_RANDOM_APPS, others with STORM_RANDOM_SEED. */
const APPS = Number(process.env.STORM_RANDOM_APPS ?? 30);
const SEED = Number(process.env.STORM_RANDOM_SEED ?? 1);
const ROUNDS = 4;
/** Where a save, or a data action, is made to fail, at one of the rows it writes there. */
const SAVE_FAILS = ["AppVersions", "AppSavePoints", "Apps"] as const;
const ACTION_FAILS = ["DataEntities", "AppFiles", "AppDataActions"] as const;
const FIELDS = ["alpha", "beta", "gamma", "delta", "box", "box.one", "bag", "extra"];
const PDF = Buffer.from("%PDF-1.4\n% a receipt\n%%EOF\n");

type Answer<T> = { ok: T } | { status: number; body: { message: string; errors?: AppIssue[] } };

// M72-T7e: random versions of Apps with random data, and random data actions, against what they may do worked out a second time
describe("random changes of an App and of its data", () => {
  let api: TestApp;
  let apps: AppsService;
  let actions: AppDataActionsService;
  let db: PrismaConnection;
  let userId: string;
  let documentsDir: string;
  let png: Buffer;
  const sealKeys = SealKeys.fromEnv(process.env);
  const keyRing = KeyRing.fromEnv(process.env);
  const did = new Map<string, number>();
  const note = (what: string, by = 1) => did.set(what, (did.get(what) ?? 0) + by);

  beforeAll(async () => {
    documentsDir = await mkdtemp(join(tmpdir(), "storm-api-random-"));
    await mkdir(join(documentsDir, "app-files"));
    process.env.DOCUMENTS_DIR = documentsDir;
    api = await createTestApp();
    apps = api.app.get(AppsService);
    actions = api.app.get(AppDataActionsService);
    db = createPrismaConnection();
    userId = (await db.client.user.findFirstOrThrow({ orderBy: { dateCreated: "asc" } })).userId;
    png = await sharp({ create: { width: 4, height: 3, channels: 3, background: { r: 200, g: 120, b: 40 } } })
      .png()
      .toBuffer();
    // Once armed, the nth row of a table written fails what writes it, or drops its connection.
    await db.client.$executeRaw`CREATE TABLE random_fail ("table" text, "left" int, "drop" boolean)`;
    await db.client.$executeRaw`CREATE SEQUENCE random_fail_rows`;
    await db.client.$executeRaw`
      CREATE FUNCTION random_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE armed random_fail%ROWTYPE;
      BEGIN
        SELECT * INTO armed FROM random_fail WHERE "table" = TG_TABLE_NAME;
        IF FOUND AND nextval('random_fail_rows') = armed."left" THEN
          IF armed."drop" THEN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(1); END IF;
          RAISE EXCEPTION 'made to fail';
        END IF;
        RETURN COALESCE(NEW, OLD);
      END $$`;
    for (const table of [...SAVE_FAILS, ...ACTION_FAILS]) {
      await db.client.$executeRawUnsafe(
        `CREATE TRIGGER random_fail BEFORE INSERT OR UPDATE OR DELETE ON "${table}" FOR EACH ROW EXECUTE FUNCTION random_fail()`,
      );
    }
  });

  afterAll(async () => {
    for (const table of [...SAVE_FAILS, ...ACTION_FAILS])
      await db.client.$executeRawUnsafe(`DROP TRIGGER IF EXISTS random_fail ON "${table}"`);
    await db.client.$executeRaw`DROP FUNCTION IF EXISTS random_fail()`;
    await db.client.$executeRaw`DROP SEQUENCE IF EXISTS random_fail_rows`;
    await db.client.$executeRaw`DROP TABLE IF EXISTS random_fail`;
    await db.client.app.deleteMany();
    await db.close();
    await api.close();
    delete process.env.DOCUMENTS_DIR;
    await rm(documentsDir, { recursive: true, force: true });
  });

  const source = ({ name, ...app }: AppSpec) => JSON.stringify({ title: name, ...app, pages: [] });

  const call = async <T>(work: () => Promise<T>): Promise<Answer<T>> => {
    try {
      return { ok: await work() };
    } catch (error) {
      if (!(error instanceof HttpException)) return { status: 500, body: { message: String(error) } };
      const body = error.getResponse();
      return {
        status: error.getStatus(),
        body: typeof body === "string" ? { message: body } : (body as { message: string; errors?: AppIssue[] }),
      };
    }
  };
  const arm = async (table: string, left: number, drop: boolean) => {
    await db.client.$executeRaw`SELECT setval('random_fail_rows', 1, false)`;
    await db.client.$executeRaw`INSERT INTO random_fail VALUES (${table}, ${left}::int, ${drop})`;
  };
  const disarm = () => db.client.$executeRaw`DELETE FROM random_fail`;

  /** Everything a save or a data action could change, of every App, and what is on disk. */
  const everything = async () => ({
    // M74-T5b1/T5b2: stored by their type's, fields' and states' ids; looked at by acronyms, as the resolver reads them.
    items: (await dataItems.inIdOrder(db.client, ANY_OWNER)).map(({ id, typeId: _typeId, ...item }) => ({ dataEntityId: id, ...item })),
    // As stored: what a save must not change (read by acronyms, a date of a state it removes isn't read any more).
    stored: await db.client.dataEntity.findMany({ orderBy: { dataEntityId: "asc" } }),
    files: (
      await db.client.appFile.findMany({ orderBy: { appFileId: "asc" }, include: { type: { select: { acronym: true } }, field: { select: { acronym: true } } } })
    ).map(({ type, field, ...row }) => ({ ...row, type: type.acronym, field: field.acronym })),
    versions: await db.client.appVersion.findMany({ orderBy: { appVersionId: "asc" } }),
    savePoints: await db.client.appSavePoint.findMany({ orderBy: { appSavePointId: "asc" } }),
    apps: await db.client.app.findMany({ orderBy: { appId: "asc" } }),
    history: await db.client.appDataAction.findMany({ orderBy: { appDataActionId: "asc" } }),
    disk: (await readdir(join(documentsDir, "app-files"))).sort(),
  });
  type Everything = Awaited<ReturnType<typeof everything>>;
  const unchangedSince = async (start: Everything, what: string) => {
    const now = await everything();
    if (!same(now, start)) expect({ what, ...now }).toEqual({ what, ...start });
    note(what);
  };

  const dataOf = (all: Everything, appId: string) => ({
    items: all.items
      .filter((i) => i.appId === appId)
      .map(
        ({ dataEntityId, type, key, value, mine, stage, stageDates }) =>
          ({ dataEntityId, type, key, value, mine, stage, stageDates }),
      ),
    files: all.files
      .filter((f) => f.appId === appId)
      .map(({ appFileId, type, field, key, path }): FileRow => ({
        appFileId,
        type,
        field,
        key,
        onDisk: all.disk.includes(path.replace("app-files/", "")),
      })),
  });
  const byId = <T extends { dataEntityId?: string; appFileId?: string }>(rows: T[]) =>
    [...rows].sort((a, b) => (a.dataEntityId ?? a.appFileId!).localeCompare(b.dataEntityId ?? b.appFileId!));

  /**
   * Items for each type, with their files, some that are no item's, some that name another item's file, and some whose
   * file is gone from the disk; as pipelines, the user and older versions of Storm may have left them.
   */
  const fill = async (made: RandomApps, appId: string, app: AppSpec, many: boolean) => {
    const { random } = made;
    const files: { appFileId: string; type: string; field: string; key: string | null; kind: "file" | "image" }[] = [];
    const items: ItemRow[] = [];
    for (const [type, spec] of Object.entries(app.types)) {
      const there = await db.client.dataEntity.count({ where: { appId, type: { acronym: type } } });
      for (let n = there > 0 ? random.below(3) : many ? 520 : random.below(9); n > 0; n--) {
        const key = `${random.pick(["k", "К", "k/", "k %"])}${randomUUID().slice(0, 8)}`;
        const file = (field: string, kind: "file" | "image"): Json => {
          // Another item's file, or another field's of this one: what names it doesn't have it.
          const others = files.filter((f) => f.type === type && f.kind === kind && (f.field === field) !== (f.key === key));
          if (others.length > 0 && random.chance(0.15)) return fileRef(random.pick(others));
          const row = { appFileId: randomUUID(), type, field, key, kind };
          files.push(row);
          return fileRef(row);
        };
        items.push(made.item(appId, type, spec, key, randomUUID(), { seal: (at, text) => sealField(sealKeys, at, text), file }));
      }
      for (const [field, f] of Object.entries(spec.fields)) {
        if ((f.type === "file" || f.type === "image") && random.chance(0.3))
          files.push({ appFileId: randomUUID(), type, field, key: null, kind: f.type });
      }
    }
    // M74-T5b1: none is left behind by a type the App doesn't have: an item is of its type by id, and a type with items
    // isn't removed.
    // M74-T5b2: as stored, by its fields' and states' ids.
    const rows: Prisma.DataEntityCreateManyInput[] = [];
    for (const { type, value, mine, stage, stageDates, ...item } of items)
      rows.push({ ...item, appId, ...(await storedOf(db.client, appId, type, { value: value, mine: mine, stage, stageDates: stageDates })), removedAt: random.chance(0.1) ? new Date() : null });
    await db.client.dataEntity.createMany({ data: rows });
    const content = (kind: "file" | "image") => (kind === "image" ? png : PDF);
    const fieldIds = new Map<string, { typeId: string; fieldId: string }>();
    for (const f of files) {
      if (!fieldIds.has(`${f.type}.${f.field}`))
        fieldIds.set(`${f.type}.${f.field}`, { typeId: await typeIdOf(db.client, appId, f.type), fieldId: await fieldIdOf(db.client, appId, f.type, f.field) });
    }
    await db.client.appFile.createMany({
      data: files.map(({ kind, type, field, ...f }) => ({
        ...f,
        ...fieldIds.get(`${type}.${field}`)!,
        appId,
        filename: kind === "image" ? "a.png" : "a.pdf",
        mime: kind === "image" ? "image/png" : "application/pdf",
        size: content(kind).length,
        sha256: createHash("sha256").update(content(kind)).digest("hex"),
        path: `app-files/${f.appFileId}${kind === "image" ? ".png" : ".pdf"}`,
      })),
    });
    for (const f of files) {
      if (random.chance(0.04)) continue;
      await writeFile(join(documentsDir, "app-files", `${f.appFileId}${f.kind === "image" ? ".png" : ".pdf"}`), content(f.kind));
    }
  };
  const fileRef = (f: { appFileId: string; kind: "file" | "image" }): Json =>
    f.kind === "image"
      ? { id: f.appFileId, name: "a.png", mime: "image/png", size: png.length }
      : { id: f.appFileId, name: "a.pdf", mime: "application/pdf", size: PDF.length };

  /**
   * A save that was taken: none of the data changed, and none of it lost its type or field, or its meaning. M74-T5b1: but
   * the files of a field (or type) it removed, which go with it.
   */
  const taken = async (start: Everything, appId: string, before: AppSpec, after: AppSpec) => {
    const end = await everything();
    const kept = (f: Everything["files"][number]) => f.appId !== appId || Object.hasOwn(after.types[f.type]?.fields ?? {}, f.field);
    const expected = { ...start, files: start.files.filter(kept) };
    for (const part of ["stored", "files", "history", "disk"] as const)
      if (!same(end[part], expected[part])) expect({ part, rows: end[part] }).toEqual({ part, rows: expected[part] });
    expect(end.versions.length).toBe(start.versions.length + 1);
    const items = dataOf(end, appId).items;
    const lost = lostBy(before, after, items);
    if (lost.length > 0)
      expect({ after: after.types, lost, items: items.filter((i) => lost.some((l) => l.startsWith(`${i.type} ${i.key}:`))) }).toEqual({
        after: after.types,
        lost: [],
      });
    note("saves taken: no data changed, nothing lost");
    return after;
  };

  /** What a refusal says to do first, as data actions: values, items or stage data deleted, or items moved to a stage. */
  const fixes = (before: AppSpec, after: AppSpec, errors: AppIssue[]): Action[] => {
    const out: Action[] = [];
    for (const { path, message } of errors) {
      const [, type, field, part, stage] = /^(\w+)(?:\.(.+)| (key|mine|stages|stage (\w+)))?$/.exec(path) ?? [];
      const was = before.types[type] as AppSpec["types"][string] | undefined;
      if (!was) continue;
      const states = after.types[type]?.stages?.states ?? [];
      if (field) out.push({ kind: "deleteField", type, field });
      else if (part === "key" || part === "mine" || (!part && message.startsWith("can't be removed")))
        out.push({ kind: "deleteItems", type });
      else if (part === "stages" && message.startsWith("can't be removed")) out.push({ kind: "deleteStages", type });
      else if (part === "stages" && /can't be in "(.+)"/.test(message))
        out.push({ kind: "deleteField", type, field: /can't be in "(.+)"/.exec(message)![1] });
      else if (part === "stages" && message.startsWith("can't begin with") && was.stages)
        out.push({ kind: "moveStage", type, from: null, to: was.stages.initial });
      else if (stage) {
        const to = states.find((s) => s !== stage && was.stages?.states.includes(s));
        out.push(to ? { kind: "moveStage", type, from: stage, to } : { kind: "deleteStages", type });
      }
    }
    return out.filter((a, i) => out.findIndex((b) => same(a, b)) === i);
  };

  const pausing = (appId: string, paused: boolean) => apps.pause(userId, appId, paused);

  const saveRound = async (made: RandomApps, appId: string, before: AppSpec): Promise<AppSpec> => {
    const { random } = made;
    const after = made.next(before);
    const start = await everything();
    let answer: Answer<unknown> | undefined;
    if (random.chance(0.3)) {
      await arm(random.pick(SAVE_FAILS), 1, random.chance(0.4));
      answer = await call(() => apps.save(userId, appId, source(after)));
      await disarm();
      if ("status" in answer && answer.status === 500) {
        await unchangedSince(start, "saves made to fail: nothing changed");
        answer = undefined;
      }
    }
    answer ??= await call(() => apps.save(userId, appId, source(after)));
    if ("ok" in answer) return taken(start, appId, before, after);
    await unchangedSince(start, "saves refused: nothing changed");
    if (answer.status === 422) return before;
    expect(answer).toMatchObject({ status: 409, body: { message: expect.stringMatching(/doesn't allow this change/) as string } });
    // Refused: when the check sees nothing that would be lost, it is said in the counts, as Storm is stricter.
    if (lostBy(before, after, dataOf(start, appId).items).length === 0)
      note(
        `saves refused, though the check sees nothing lost: ${answer.body.errors?.[0]?.message.replace(/\d+ items?/, "N items").slice(0, 60)}`,
      );
    if (!random.chance(0.6)) return before;

    // What it says to do first, done while paused, then saved again.
    await pausing(appId, true);
    for (const action of fixes(before, after, answer.body.errors ?? [])) await act(made, appId, before, action, true);
    await pausing(appId, false);
    const again = await everything();
    const saved = await call(() => apps.save(userId, appId, source(after)));
    if ("ok" in saved) {
      note("saves taken after their data was changed as they said");
      return taken(again, appId, before, after);
    }
    await unchangedSince(again, "saves refused: nothing changed");
    return before;
  };

  /**
   * A data action looked at, then done as it was seen (sometimes not, or made to fail): it does what was worked out,
   * and nothing else; refused, or failed, nothing changes.
   */
  const act = async (made: RandomApps, appId: string, app: AppSpec, action: Action, asSaid = false) => {
    const { random } = made;
    const start = await everything();
    const began = Date.now();
    const data = dataOf(start, appId);
    const outright = refusedOutright(app, action);
    const looked = await call(() => actions.preview(userId, appId, action));
    await unchangedSince(start, "looks: nothing changed");
    if (outright === "no such type") {
      expect(looked).toMatchObject({ status: 404 });
      return;
    }
    if (!("ok" in looked)) throw new Error(`${JSON.stringify(action)}: ${JSON.stringify(looked)}`);
    const preview: DataActionPreview = looked.ok;
    const wanted = outright ? null : done(app, action, data.items, data.files);
    if (!wanted) expect([action, preview.refusals.length > 0]).toEqual([action, true]);
    else {
      expect({ action, counts: preview.counts, skipped: preview.skipped.length }).toEqual({
        action,
        counts: wanted.counts,
        skipped: Math.min(100, wanted.skipped.length),
      });
      const nothing = wanted.counts.items === 0 ? [{ path: "", message: "There is nothing to change" }] : [];
      expect({ action, refusals: preview.refusals }).toEqual({ action, refusals: nothing });
    }
    if (asSaid && wanted && wanted.counts.items > 0) note(`done as a refusal said: ${action.kind}`);
    const run = () => call(() => actions.run(userId, appId, { action: action, expect: preview.counts }));
    if (!wanted || wanted.counts.items === 0) {
      expect(await run()).toMatchObject({ status: 409 });
      await unchangedSince(start, "actions refused: nothing changed");
      return;
    }
    if (random.chance(0.1)) {
      // What wasn't seen isn't done.
      const other = { ...preview.counts, items: preview.counts.items + 1 };
      expect(await call(() => actions.run(userId, appId, { action: action, expect: other }))).toMatchObject({ status: 409 });
      await unchangedSince(start, "actions seen otherwise: nothing changed");
    }
    if (random.chance(0.3)) {
      const table = random.pick(ACTION_FAILS);
      await arm(table, table === "AppDataActions" ? 1 : 1 + random.below(4), random.chance(0.3));
      const failed = await run();
      await disarm();
      if ("status" in failed) {
        expect(failed.status).toBe(500);
        await unchangedSince(start, `actions made to fail: nothing changed, no file left on disk`);
      } else return checkDone(start, appId, action, wanted, data, began);
    }
    const ran = await run();
    if (!("ok" in ran)) throw new Error(`${JSON.stringify(action)}: ${JSON.stringify(ran)}`);
    await checkDone(start, appId, action, wanted, data, began);
  };

  /** After an action: its App's items and files as worked out, its new files copies of the right ones, all else as it was. */
  const checkDone = async (
    start: Everything,
    appId: string,
    action: Action,
    wanted: ReturnType<typeof done>,
    data: ReturnType<typeof dataOf>,
    began: number,
  ) => {
    const end = await everything();
    const now = dataOf(end, appId);
    const was = new Set(start.files.map((f) => f.appFileId));
    const fresh = end.files.filter((f) => !was.has(f.appFileId));
    const used = new Set<string>();
    const expected = new Map(wanted.items.map((item) => [item.dataEntityId, item]));
    // M74-T5b3: a sealed value belongs to its type's and field's ids.
    const ids = await appTypes.ids(db.client, { userId }, { kind: "app", id: appId });
    const sealedHere = (type: string, key: string, field: string) => sealedAt({ ...(ids.tryField(type, field) ?? { typeId: "", fieldId: "" }), key });
    const seen = now.items.map((row) => {
      const want = expected.get(row.dataEntityId);
      const out = structuredClone(row);
      for (const part of ["value", "mine"] as const) {
        const at = action.kind === "copyField" ? action.to : "";
        const [mark, value] = part === "mine" ? [want?.mine[at], out.mine[at]] : [readAt(want?.value, at), readAt(out.value, at)];
        if (mark instanceof Sealed && plain(value) && opened(value, sealedHere(row.type, row.key, at)) === mark.text)
          setPart(out, part, at, mark);
        if (mark instanceof FileCopy && plain(value)) {
          const copy = fresh.find((f) => f.appFileId === value.id);
          const of = start.files.find((f) => f.appFileId === mark.of)!;
          if (
            copy &&
            !used.has(copy.appFileId) &&
            copy.key === row.key &&
            copy.type === row.type &&
            copy.field === at &&
            copy.sha256 === of.sha256 &&
            value.name === of.filename
          ) {
            used.add(copy.appFileId);
            setPart(out, part, at, mark);
          }
        }
      }
      for (const [state, date] of Object.entries(out.stageDates)) {
        if (
          want?.stageDates[state] === ACTED_AT &&
          !data.items.find((i) => i.dataEntityId === row.dataEntityId)?.stageDates[state] &&
          Date.parse(date) >= began &&
          Date.parse(date) <= Date.now()
        )
          out.stageDates[state] = ACTED_AT;
      }
      return out;
    });
    expect({ action, items: byId(seen) }).toEqual({ action, items: byId(wanted.items) });
    expect({ action, files: byId(now.files.filter((f) => was.has(f.appFileId))) }).toEqual({ action, files: byId(wanted.files) });
    expect([action, fresh.length, used.size]).toEqual([action, action.kind === "copyField" ? wanted.counts.files : 0, fresh.length]);
    // What is on disk: what was, but the files of the rows that went, and with the new ones.
    const gone = start.files.filter((f) => !end.files.some((e) => e.appFileId === f.appFileId));
    const name = (path: string | null) => path?.replace("app-files/", "");
    const disk = [
      ...start.disk.filter((f) => !gone.some((g) => [name(g.path), name(g.thumbPath)].includes(f))),
      ...fresh.flatMap((f) => [name(f.path)!, ...(f.thumbPath ? [name(f.thumbPath)!] : [])]),
    ];
    expect({ action, disk: end.disk }).toEqual({ action, disk: disk.sort() });
    // Another App's, the App's versions, and its items' other columns stay as they were; one line in its history.
    const rest = (all: Everything) => ({
      items: all.items.filter((i) => i.appId !== appId),
      files: all.files.filter((f) => f.appId !== appId),
      times: all.items
        .filter((i) => i.appId === appId && expected.has(i.dataEntityId))
        .map((i) => [i.dataEntityId, i.firstSeenAt, i.lastSeenAt, i.removedAt]),
      versions: all.versions,
      savePoints: all.savePoints,
    });
    expect(rest(end)).toEqual(rest(start));
    expect(end.history.length).toBe(start.history.length + 1);
    expect(end.history.find((h) => !start.history.some((s) => s.appDataActionId === h.appDataActionId))).toMatchObject({
      appId,
      kind: action.kind,
      counts: wanted.counts,
    });
    note(`actions done as worked out: ${action.kind}`);
    note("items changed by actions", wanted.counts.items);
    note("items skipped by copies", wanted.counts.skipped);
    note("files copied", action.kind === "copyField" ? wanted.counts.files : 0);
  };

  const opened = (value: Json, at: string): string | null => {
    try {
      return openField(keyRing, value as unknown as Parameters<typeof openField>[1], at);
    } catch {
      return null;
    }
  };
  const readAt = (value: Json | undefined, path: string): unknown => {
    let at: unknown = value;
    for (const name of path.split(".")) at = plain(at) ? at[name] : undefined;
    return at;
  };
  const setPart = (row: ItemRow, part: "value" | "mine", path: string, mark: unknown) => {
    if (part === "mine") row.mine[path] = mark;
    else {
      const names = path.split(".");
      const last = names.pop()!;
      let at = row.value;
      for (const name of names) at = at[name] as Json;
      at[last] = mark;
    }
  };

  /** One of each kind, now and then of what isn't there; copies mostly between fields that may take each other's. */
  const randomAction = (random: Random, app: AppSpec): Action => {
    const type = random.chance(0.04) ? "Nope" : random.pick(Object.keys(app.types));
    const spec = Object.hasOwn(app.types, type) ? app.types[type] : undefined;
    const fields = spec ? Object.keys(spec.fields) : ["alpha"];
    const states = spec?.stages?.states ?? ["new", "open"];
    switch (random.below(10)) {
      case 0:
      case 1:
        return { kind: "deleteField", type, field: random.chance(0.1) ? random.pick(FIELDS) : random.pick(fields) };
      case 2:
        return { kind: "deleteItems", type };
      case 3:
        return { kind: "deleteStages", type };
      case 4:
      case 5:
        return {
          kind: "moveStage",
          type,
          from: random.chance(0.3) ? null : random.pick(states),
          to: random.chance(0.05) ? "nowhere" : random.pick(states),
        };
      default: {
        const from = random.pick(fields);
        const alike = spec
          ? fields.filter((f) => f !== from && refusedOutright(app, { kind: "copyField", type, from, to: f }) === null)
          : [];
        return { kind: "copyField", type, from, to: alike.length > 0 && random.chance(0.7) ? random.pick(alike) : random.pick(fields) };
      }
    }
  };

  const actionsRound = async (made: RandomApps, appId: string, app: AppSpec) => {
    const { random } = made;
    if (random.chance(0.1)) {
      // Not while it isn't paused.
      const start = await everything();
      const action = randomAction(random, app);
      const looked = await call(() => actions.preview(userId, appId, action));
      if ("ok" in looked) {
        expect(looked.ok.refusals.map((r) => r.message)).toContainEqual(expect.stringMatching(/^Pause /) as string);
        expect(await call(() => actions.run(userId, appId, { action: action, expect: looked.ok.counts }))).toMatchObject({
          status: 409,
        });
      }
      await unchangedSince(start, "actions while not paused: nothing changed");
    }
    await pausing(appId, true);
    for (let n = 1 + random.below(3); n > 0; n--) await act(made, appId, app, randomAction(random, app));
    await pausing(appId, false);
  };

  it(
    `saves change none of the data; data actions do what was seen, and nothing else (${APPS} Apps from seed ${SEED})`,
    async () => {
      const failed: string[] = [];
      const examples = exampleTypes();
      for (let seed = SEED; seed < SEED + APPS && failed.length < 5; seed++) {
        const made = new RandomApps(new Random(seed));
        await disarm();
        await db.client.app.deleteMany();
        await rm(join(documentsDir, "app-files"), { recursive: true });
        await mkdir(join(documentsDir, "app-files"));
        // Every third one begins as one of the examples, each in turn.
        const example = seed % 3 === 0 ? examples[(seed / 3) % examples.length] : undefined;
        let app = example ? { ...structuredClone(example), name: "Random" } : made.app("Random");
        if (example) note(`example ${example.name}`);
        // Another App of the same types and data, which nothing here may change.
        for (const name of ["Other", "Random"]) {
          const { appId } = await apps.create(userId, source({ ...app, name }));
          await fill(made, appId, app, name === "Random" && seed % 40 === 0);
          if (name === "Other") continue;
          for (let n = 1; n <= ROUNDS; n++) {
            const before = app;
            try {
              app = await saveRound(made, appId, before);
              await actionsRound(made, appId, app);
              await fill(made, appId, app, false);
            } catch (error) {
              failed.push(`Seed ${seed}, round ${n}, from ${JSON.stringify(before.types)}:\n${(error as Error).message}`);
              break;
            }
          }
        }
      }
      if (process.env.STORM_RANDOM_APPS)
        process.stdout.write(
          `${[...did]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([what, n]) => `${n} ${what}`)
            .join("\n")}\n`,
        );
      if (failed.length > 0) throw new Error(failed.join("\n\n"));
      // It is worth something only if it did all of this; a few Apps may not.
      const wanted = [
        "saves taken: no data changed, nothing lost",
        "saves refused: nothing changed",
        "saves made to fail: nothing changed",
        "saves taken after their data was changed as they said",
      ];
      const kinds = ["deleteField", "deleteItems", "deleteStages", "moveStage", "copyField"].map(
        (kind) => `actions done as worked out: ${kind}`,
      );
      for (const what of APPS < 30
        ? []
        : [...wanted, ...kinds, "actions made to fail: nothing changed, no file left on disk", "actions refused: nothing changed"]) {
        expect([...did.keys()]).toContain(what);
      }
    },
    Math.max(120_000, APPS * 15_000),
  );
});
