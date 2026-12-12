import { type AppMenuItem, type AppMenuPage } from "@realentity/storm-shared";
import { useOutletContext } from "react-router-dom";
import { type Loaded } from "./use-load";

/** What the signed-in layout loads once for its pages: the installed Apps. */
export interface LayoutContext {
  apps: Loaded<AppMenuItem[]>;
  /** Proposals waiting for a decision, all of them. */
  pending: number;
}

export function useLayout(): LayoutContext {
  return useOutletContext<LayoutContext>();
}

/** Where one of an App's pages is. */
export function appPageUrl(appId: string, page: Pick<AppMenuPage, "kind" | "type">): string {
  return `/${page.kind === "report" ? "r" : "a"}/${appId}/${encodeURIComponent(page.type)}`;
}

/**
 * Where an App opens: one of Storm's own, its own page (M77-T2b); else its first page; one without pages opens where it
 * is managed.
 */
export function appUrl(app: Pick<AppMenuItem, "appId" | "pages" | "opens">): string {
  if (app.opens) return app.opens;
  return app.pages[0] ? appPageUrl(app.appId, app.pages[0]) : `/apps/${app.appId}`;
}

/** M77-T2b: the App of Storm's own whose page this is (`/topics/…` is Topics'). */
export function systemAppAt(apps: readonly AppMenuItem[], pathname: string): AppMenuItem | undefined {
  return apps.find((a) => a.opens !== null && (pathname === a.opens || pathname.startsWith(`${a.opens}/`)));
}
