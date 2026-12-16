import { useSearchParams } from "react-router-dom";
import { api } from "./endpoints";
import { useLoad } from "./use-load";

export const PAGE = 50;
/** M65: a filter's values in the link: ?f.tags=home&f.tags=work&f.due=2026-11-25. */
export const FILTER_PARAM = "f.";

/** M65: what the list shows, as its link says (a link opens it filtered, searched, on its tab and page). */
function listState(params: URLSearchParams) {
  const filter: Record<string, string[]> = {};
  for (const [name, value] of params) {
    if (name.startsWith(FILTER_PARAM) && value) (filter[name.slice(FILTER_PARAM.length)] ??= []).push(value);
  }
  return {
    tab: params.get("tab") === "removed" ? ("removed" as const) : ("current" as const),
    q: params.get("q")?.trim() || undefined,
    offset: Math.max(0, Math.floor(Number(params.get("offset"))) || 0),
    filter,
  };
}

/**
 * M31, M65: a type's list as its link says (tab, filters, search, page), read again when a run ends. M68-T2: shared by
 * the App's list page and the Data page's type, which shows it read-only.
 */
export function useTypeList(appId: string, type: string) {
  const [params, setParams] = useSearchParams();
  const state = listState(params);
  const { tab, q, offset, filter } = state;
  const list = useLoad(
    () =>
      api.apps.page(appId, type, {
        tab,
        q,
        offset,
        limit: PAGE,
        filter: Object.keys(filter).length
          ? JSON.stringify(
              Object.fromEntries(Object.entries(filter).map(([field, values]) => [field, values.length === 1 ? values[0] : values])),
            )
          : undefined,
      }),
    [appId, type, params.toString()],
    (signal) => signal.type === "run" && (signal.status === "DONE" || signal.status === "FAILED"),
  );
  /** The link changed as `change` says; back to the first rows unless it moves them. */
  const go = (change: (next: URLSearchParams) => void) => {
    const next = new URLSearchParams(params);
    next.delete("offset");
    change(next);
    setParams(next);
  };
  return { appId, type, list, state, go };
}

export type TypeListState = ReturnType<typeof useTypeList>;
