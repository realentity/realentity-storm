import { type AppMenuPage } from "@realentity/storm-shared";
import { type ReactNode, useEffect } from "react";

/** What the browser's tab says outside an App. */
export const STORM_TITLE = "Storm";

/** A page's kind, as a breadcrumb names it when its own name is the App's (Memos' Memos: Home › Memos › List). */
const KIND_LABEL: Record<AppMenuPage["kind"], string> = { list: "List", report: "Report" };

/** A step of a breadcrumb: its label and, but for where the user is, where it leads. */
export interface TrailStep {
  label: ReactNode;
  to?: string;
}

/**
 * An App's breadcrumb after its own step, whose first step is the page: a page named as the App is named by its kind
 * instead, so the trail doesn't say the App twice (Home › Memos › List, not Home › Memos › Memos). The steps after it
 * (a data item) as they are, whatever their name.
 */
export function namedTrail<T extends TrailStep>(app: string, kind: AppMenuPage["kind"] | undefined, trail: T[]): T[] {
  const [page, ...rest] = trail;
  if (!kind || !page || typeof page.label !== "string" || page.label.trim() !== app.trim()) return trail;
  return [{ ...page, label: KIND_LABEL[kind] }, ...rest];
}

/** Sets the browser's tab to the App's name while its page is open; back to Storm when it closes. */
export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = title || STORM_TITLE;
  }, [title]);
  useEffect(
    () => () => {
      document.title = STORM_TITLE;
    },
    [],
  );
}
