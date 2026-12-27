import { apps, type PrismaClient } from "@realentity/storm-db";
import { readAppSource, settingDefaults, type CompiledDefinition } from "@realentity/storm-shared";

/** M50: what fills a run's slots: credentials and email accounts (M50-T7) by id, settings as text. */
export interface RunBindings {
  credentials: Record<string, string>;
  emailAccounts: Record<string, string>;
  googleAccounts: Record<string, string>;
  settings: Record<string, string>;
}

/**
 * The bindings of a run's pipeline and of its App's install (M50): the pipeline's own over its App's, for the same
 * slot, over the settings' defaults (M73-T10). Read when the run is loaded, so a run sees one set of them throughout.
 */
export async function loadBindings(
  prisma: PrismaClient,
  userId: string,
  pipelineId: string,
  definition: CompiledDefinition,
): Promise<RunBindings> {
  const appId =
    definition.refs?.appId ??
    (definition.app
      ? (await apps.tryGet(prisma, { userId }, { kind: "app", acronym: definition.app, scope: { userId } }))?.appId
      : undefined);
  const rows = await prisma.binding.findMany({
    where: { OR: [{ pipelineId }, ...(appId ? [{ appId }] : [])] },
    orderBy: { pipelineId: { sort: "asc", nulls: "first" } },
  });
  // M73-T10: a setting with a default, the App's or the pipeline's own, is it until the user types one.
  const app = appId ? await apps.tryCurrent(prisma, { userId }, { kind: "app", id: appId }) : null;
  const appNeeds = app?.version ? readAppSource(app.version.source).needs : undefined;
  const bindings: RunBindings = { credentials: {}, emailAccounts: {}, googleAccounts: {}, settings: settingDefaults(appNeeds, definition.needs) };
  // The App's first, then the pipeline's over them.
  for (const row of [...rows.filter((r) => r.appId), ...rows.filter((r) => r.pipelineId)]) {
    if (row.credentialId) bindings.credentials[row.slot] = row.credentialId;
    if (row.emailAccountId) bindings.emailAccounts[row.slot] = row.emailAccountId;
    if (row.googleAccountId) bindings.googleAccounts[row.slot] = row.googleAccountId;
    // An empty text is a setting not typed: its default stays.
    if (row.text !== null && (row.text !== "" || !Object.hasOwn(bindings.settings, row.slot))) bindings.settings[row.slot] = row.text;
  }
  return bindings;
}
