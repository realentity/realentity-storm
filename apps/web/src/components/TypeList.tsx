import { type ViewRow } from "@realentity/storm-shared";
import { IconCopy, IconDownload } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { toast } from "react-toastify";
import { errorMessage } from "../lib/api";
import { api } from "../lib/endpoints";
import { FILTER_PARAM, PAGE, type TypeListState } from "../lib/type-list";
import { FilterControl } from "./FilterControls";
import { ListTable } from "./ListTable";
import { Empty, ErrorAlert } from "./ui";

/**
 * The list's card: its tabs (current, removed), its filters (a calendar beside it), search, its rows with their groups,
 * and its pages. `moves`: the buttons of a row's stage moves; without them, none are shown (read-only).
 */
export function TypeListCard({
  view,
  rowLink,
  moves,
}: {
  view: TypeListState;
  rowLink: (row: ViewRow) => string | null;
  moves?: (row: ViewRow, to: string) => ReactNode;
}) {
  const { appId, type, list, state, go, shown: query } = view;
  const { tab, q, offset, filter } = state;
  const [search, setSearch] = useState(q ?? "");
  // Another list, or the link's search changed (back, a link): the box shows the link's.
  const [shown, setShown] = useState(`${appId}/${type}?${q ?? ""}`);
  if (shown !== `${appId}/${type}?${q ?? ""}`) {
    setShown(`${appId}/${type}?${q ?? ""}`);
    setSearch(q ?? "");
  }
  if (!list.data) return null;
  const { page, rows, total, counts, groups, sources } = list.data;
  const pick = (field: string, values: string[]) =>
    go((next) => {
      next.delete(FILTER_PARAM + field);
      for (const value of values) next.append(FILTER_PARAM + field, value);
    });
  const setOffset = (to: number) => go((next) => (to > 0 ? next.set("offset", String(to)) : next.delete("offset")));
  const control = (f: (typeof page.filters)[number]) => (
    <FilterControl
      key={f.field}
      filter={f}
      source={f.source ? sources[f.source] : undefined}
      value={filter[f.field] ?? []}
      onChange={(values) => pick(f.field, values)}
    />
  );
  const calendars = page.filters.filter((f) => f.control === "calendar");
  // M68-T4: every row the tab, search and filters give, as CSV, from the api.
  const copyCsv = () =>
    void api.apps
      .pageCsv(appId, type, query)
      .then((csv) => navigator.clipboard.writeText(csv))
      .then(() => toast.success(`Copied ${total} as CSV`))
      .catch((error: unknown) => toast.error(errorMessage(error)));

  return (
    <div className={calendars.length ? "row g-3" : undefined}>
      {/* M65: a calendar beside the list, picking its day. */}
      {calendars.length > 0 && <div className="col-lg-3 d-flex flex-column gap-3">{calendars.map(control)}</div>}
      <div className={calendars.length ? "col-lg-9" : undefined}>
        <div className="card">
          <div className="card-header">
            <ul className="nav nav-tabs card-header-tabs" role="tablist">
              {(["current", ...(page.removed ? ["removed" as const] : [])] as const).map((t) => (
                <li key={t} className="nav-item">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={t === tab}
                    className={`nav-link ${t === tab ? "active" : ""}`}
                    onClick={() => go((next) => (t === "current" ? next.delete("tab") : next.set("tab", t)))}
                  >
                    {t === "current" ? "Current" : "Removed"}
                    <span className="badge bg-secondary-lt ms-2">{counts[t]}</span>
                  </button>
                </li>
              ))}
            </ul>
            {total > 0 && (
              <div className="card-actions btn-list">
                <button type="button" className="btn btn-sm" onClick={copyCsv} data-testid="list-copy-csv">
                  <IconCopy size={16} className="me-1" />
                  Copy as CSV
                </button>
                <a className="btn btn-sm" href={api.apps.pageCsvUrl(appId, type, query)} download data-testid="list-download-csv">
                  <IconDownload size={16} className="me-1" />
                  Download CSV
                </a>
              </div>
            )}
          </div>
          <div className="card-body border-bottom py-2 d-flex flex-wrap gap-2 align-items-center">
            {page.filters.filter((f) => f.control !== "calendar").map(control)}
            <form
              className="ms-auto"
              onSubmit={(e) => {
                e.preventDefault();
                go((next) => (search.trim() ? next.set("q", search.trim()) : next.delete("q")));
              }}
            >
              <input
                className="form-control form-control-sm"
                placeholder="Search…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Search"
              />
            </form>
          </div>
          <ErrorAlert error={list.error} />
          {rows.length === 0 ? (
            <Empty>{q || Object.keys(filter).length ? "Nothing matches." : `No ${page.label.toLowerCase()} yet.`}</Empty>
          ) : (
            <ListTable page={moves ? page : { ...page, moves: null }} rows={rows} groups={groups} rowLink={rowLink} moves={moves} />
          )}
          {total > PAGE && (
            <div className="card-footer d-flex gap-2 align-items-center">
              <button type="button" className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                Previous
              </button>
              <span className="text-secondary small">
                {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
              </span>
              <button type="button" className="btn btn-sm" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
                Next
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
