/**
 * M75-T3: what went wrong when a step read from outside (an API, a database, a mailbox), by kind, kept on its run's step
 * (`Step.failureKind`) beside its message. `mapping` is no failure of the step: an item that can't be made into a data
 * item is left out and said in data.mapTo's `invalid`, and the run is marked as having items left out.
 */
export const READ_FAILURE_KINDS = ["connection", "auth", "answer", "shape", "mapping"] as const;
export type ReadFailureKind = (typeof READ_FAILURE_KINDS)[number];

/** Each kind as the run page says it. */
export const READ_FAILURE_TITLES: Record<ReadFailureKind, string> = {
  connection: "Can't reach it",
  auth: "The credential doesn't work",
  answer: "The request failed",
  shape: "The answer can't be read",
  mapping: "Items can't be made of it",
};

export function isReadFailureKind(value: unknown): value is ReadFailureKind {
  return typeof value === "string" && (READ_FAILURE_KINDS as readonly string[]).includes(value);
}

const BLANK = "•••";

/** A query parameter whose value is a secret by its name (`?apikey=`, `&access_token=`, `?sig=`). */
const SECRET_PARAMETER = /([?&;](?:[\w-]*(?:key|token|secret|password|passwd|pwd|signature|sig|auth|credential)s?)=)[^&#\s"'<>]+/gi;

/**
 * M75-T3: a message, an excerpt of an answer or an address with what looks like a secret blanked, before it is kept or
 * shown: a URL's password (`postgres://u:•••@host`), a secret's query parameter, an Authorization header, a bearer
 * token, a connection string's `password=`. The values a step opened are masked by the step itself; this catches what
 * an outside system writes back in its own words.
 */
export function blankSecrets(text: string): string {
  return text
    // A scheme starts where its characters do, so a long run of them is read once.
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/?#@"'<>]+:)[^\s@/"'<>]+@/gi, `$1${BLANK}@`)
    .replace(SECRET_PARAMETER, `$1${BLANK}`)
    .replace(/(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?)(?:(bearer|basic|token|digest)\s+)?[^\s"',;}]+/gi, (_m, head: string, scheme?: string) => `${head}${scheme ? `${scheme} ` : ""}${BLANK}`)
    .replace(/\b(bearer)\s+(?!•)[\w.~+/=-]{6,}/gi, `$1 ${BLANK}`)
    // M73-T4: a name ending in it too (DB_PASSWORD=, PGPASSWORD=), as an environment or a connection string writes it.
    .replace(/(\b[\w-]*(?:password|passwd)\s*=\s*)(?!•)(?:'[^']*'|[^\s;&'"]+)/gi, `$1${BLANK}`);
}

/** The kinds a step fails with: `mapping` leaves an item out, it fails nothing. */
export type ReadFailureCause = Exclude<ReadFailureKind, "mapping">;

/** M75-T3: a step's read failed, saying which kind: kept on its run's step as `failureKind`. */
export class ReadFailure extends Error {
  constructor(
    readonly kind: ReadFailureCause,
    message: string,
    /** M75-T4: the answer's HTTP status, when there was one (the outside requests' log keeps it). */
    readonly status?: number,
  ) {
    super(message);
    this.name = "ReadFailure";
  }
}

/** A failure's kind when it is a read's; null for any other. */
export function failureKindOf(error: unknown): ReadFailureCause | null {
  return error instanceof ReadFailure ? error.kind : null;
}

/** An answer's status as a failure: the credential not taken (401, 403), else the request failed. */
export function statusKind(status: number): "auth" | "answer" {
  return status === 401 || status === 403 ? "auth" : "answer";
}

/** A short, one-line excerpt of an answer's body, its secrets blanked: what a failure shows of it. */
export function excerptOf(text: string, max = 200): string {
  const line = blankSecrets(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
