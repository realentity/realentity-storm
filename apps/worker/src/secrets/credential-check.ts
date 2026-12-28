import { type KeyRing, open, openField } from "@realentity/storm-crypto";
import { ANY_OWNER, credentials, dataItems, emailAccounts, googleAccounts, type PrismaClient } from "@realentity/storm-db";
import { isSealed } from "@realentity/storm-shared";

export interface CredentialCheck {
  ok: string[];
  /** Names (never values) of credentials that don't open: wrong or missing ENCRYPTION_KEY, or tampered rows. */
  failed: { name: string; keyVersion: number }[];
}

/** Opens every credential with the current keys and discards the values (restore drill, after a key change). */
export async function checkCredentials(prisma: PrismaClient, keys: KeyRing): Promise<CredentialCheck> {
  // Every user's (M74-T9a: ANY_OWNER), by name.
  const rows = await credentials.list(prisma, ANY_OWNER, { orderBy: { name: "asc" } });
  const result: CredentialCheck = { ok: [], failed: [] };
  for (const row of rows) {
    try {
      open(keys, row.credentialId, row);
      result.ok.push(row.name);
    } catch {
      result.failed.push({ name: row.name, keyVersion: row.keyVersion });
    }
  }
  // M50-T7: email accounts' app passwords, by their address; every user's (M74-T9b: ANY_OWNER).
  for (const row of await emailAccounts.list(prisma, ANY_OWNER, { orderBy: { address: "asc" } })) {
    try {
      open(keys, row.emailAccountId, row);
      result.ok.push(`email ${row.address}`);
    } catch {
      result.failed.push({ name: `email ${row.address}`, keyVersion: row.keyVersion });
    }
  }
  // M79-T1: Google accounts' refresh tokens, by their address; every user's.
  for (const row of await googleAccounts.list(prisma, ANY_OWNER, { orderBy: { email: "asc" } })) {
    try {
      open(keys, row.googleAccountId, row);
      result.ok.push(`google ${row.email}`);
    } catch {
      result.failed.push({ name: `google ${row.email}`, keyVersion: row.keyVersion });
    }
  }
  // M52: App entities' encrypted fields, by where they are (never their values).
  let opened = 0;
  for (const row of await dataItems.inIdOrder(prisma, ANY_OWNER)) {
    for (const json of [row.value, row.mine]) {
      for (const [field, value] of Object.entries(json)) {
        if (!isSealed(value)) continue;
        try {
          openField(keys, value);
          opened++;
        } catch {
          result.failed.push({ name: `${row.type} ${row.key}: ${field}`, keyVersion: value.$sealed.keyVersion });
        }
      }
    }
  }
  if (opened > 0) result.ok.push(`${opened} encrypted field${opened === 1 ? "" : "s"}`);
  return result;
}
