import { type EmailMessage } from "@realentity/storm-steps";

type Bounce = NonNullable<EmailMessage["bounce"]>;

const REPORT_TYPES = ["message/delivery-status", "message/global-delivery-status"];

/**
 * M59-T7: a delivery report's bounce (RFC 3464; RFC 6533 for the global kind): the first recipient the report says
 * failed, else the first it names, with its status; `permanent` when it failed with a 5.x.x status. Read from the raw
 * message's report part (a mail parser folds that part into the text), never from the text a server writes around
 * it; null when there is none, or it names no recipient.
 */
export function bounceOf(source: Buffer | string): Bounce | null {
  const report = reportPart(typeof source === "string" ? source : source.toString("utf8"));
  if (report === null) return null;
  // The per-message fields, then one block per recipient, separated by an empty line.
  const blocks = report
    .replace(/\n[ \t]+/g, " ")
    .split(/\n\s*\n/)
    .map(fieldsOf);
  const recipients = blocks
    .map((f) => ({ recipient: addressOf(f["final-recipient"] ?? f["original-recipient"]), action: (f.action ?? "").toLowerCase(), status: (f.status ?? "").trim() }))
    .filter((r): r is { recipient: string; action: string; status: string } => r.recipient !== null);
  const chosen = recipients.find((r) => r.action === "failed") ?? recipients[0];
  if (!chosen) return null;
  return { recipient: chosen.recipient, status: chosen.status, permanent: chosen.action === "failed" && /^5\./.test(chosen.status) };
}

/** The report's content, decoded, from a multipart/report message (or one inside a multipart/mixed); null if none. */
function reportPart(raw: string, depth = 0): string | null {
  const { headers, body } = split(raw.replace(/\r\n/g, "\n"));
  const type = headers["content-type"] ?? "";
  const media = (type.split(";")[0] ?? "").trim().toLowerCase();
  if (REPORT_TYPES.includes(media)) return decoded(body, headers["content-transfer-encoding"]);
  if (!media.startsWith("multipart/") || depth > 3) return null;
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (!boundary) return null;
  for (const part of body.split(`--${boundary}`).slice(1)) {
    if (part.startsWith("--")) break;
    const found = reportPart(part.replace(/^\n/, ""), depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** A message's (or part's) headers, unfolded and by lowercased name, and its body. */
function split(raw: string): { headers: Record<string, string>; body: string } {
  const end = raw.indexOf("\n\n");
  const head = (end < 0 ? raw : raw.slice(0, end)).replace(/\n[ \t]+/g, " ");
  return { headers: fieldsOf(head), body: end < 0 ? "" : raw.slice(end + 2) };
}

function decoded(body: string, encoding: string | undefined): string {
  const kind = (encoding ?? "").trim().toLowerCase();
  if (kind === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (kind === "quoted-printable") return body.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return body;
}

/** A block's fields by their lowercased names. */
function fieldsOf(block: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) fields[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return fields;
}

/** "rfc822; someone@example.com" (or "utf-8; …"): the address, lowercased. */
function addressOf(value: string | undefined): string | null {
  const address = value?.split(";").slice(1).join(";").trim().replace(/^<|>$/g, "");
  return address && address.includes("@") ? address.toLowerCase() : null;
}
