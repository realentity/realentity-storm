import { ReadFailure } from "@realentity/storm-shared";
import { type OutsideRequestReport, type StepContext } from "./step-executor";

/** Where a request went and with what: what it reports besides how it went. */
export type OutsideRequestTo = Pick<OutsideRequestReport, "connection" | "method" | "path" | "using">;

/**
 * M75-T4: one outside request, timed and reported to the outside requests' log: how it went (its status, a failure's
 * kind), how long it took. A failure that isn't a read's (refused before anything was sent: a host the policy doesn't
 * allow, a credential not for it) is no request, and isn't reported.
 */
export async function reported<T>(
  context: Pick<StepContext, "requested"> | undefined,
  to: OutsideRequestTo,
  work: () => Promise<T>,
  statusOf: (value: T) => number | null = () => null,
): Promise<T> {
  const started = performance.now();
  const took = () => performance.now() - started;
  let value: T;
  try {
    value = await work();
  } catch (error) {
    if (error instanceof ReadFailure)
      await context?.requested?.({ ...to, status: error.status ?? null, failureKind: error.kind, durationMs: took() });
    throw error;
  }
  await context?.requested?.({ ...to, status: statusOf(value), failureKind: null, durationMs: took() });
  return value;
}

/** An address as the log keeps it: its origin, and its path without the query. */
export function requestTo(address: string): Pick<OutsideRequestReport, "connection" | "path"> {
  const url = new URL(address);
  return { connection: url.origin, path: url.pathname };
}

/** The credentials a step's slots are bound to, by id, as the log keeps them. */
export function usingSlots(context: Pick<StepContext, "credentials">, slots: readonly string[], ids: readonly string[] = []): string[] {
  const bound = slots.flatMap((slot) => (context.credentials?.[slot] ? [context.credentials[slot]] : []));
  return [...new Set([...bound, ...ids])].map((id) => `credential:${id}`);
}
