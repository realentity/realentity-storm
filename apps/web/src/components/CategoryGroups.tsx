import { categoryKey, OTHER_CATEGORY, type CategoryGroup } from "@realentity/storm-shared";
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";

/**
 * Row 54: items in their categories' groups, each under its heading, folded and unfolded by it (remembered in this
 * browser, per page). The items without a category are Other, last; when they are all there is, they have no heading,
 * as before categories. `last`: a group of the page's own after them (Storm's own Apps), never one of the categories.
 */
export function CategoryGroups<T>({
  groups,
  last,
  page,
  render,
  testId,
}: Readonly<{
  groups: CategoryGroup<T>[];
  last?: { name: string; items: T[] };
  /** Whose folded groups these are: "apps", "examples". */
  page: string;
  render: (items: T[]) => ReactNode;
  testId: string;
}>) {
  const [folded, setFolded] = useState<string[]>(() => readFolded(page));
  const toggle = (key: string) => {
    const next = folded.includes(key) ? folded.filter((k) => k !== key) : [...folded, key];
    setFolded(next);
    writeFolded(page, next);
  };
  const plain = groups.length === 1 && groups[0].category === null;
  const sections = [
    ...groups.map((g) => ({ key: `category:${categoryKey(g.category) ?? ""}`, name: g.category ?? OTHER_CATEGORY, items: g.items })),
    ...(last && last.items.length > 0 ? [{ key: "last", name: last.name, items: last.items }] : []),
  ];
  return (
    <>
      {sections.map((section, i) => {
        if (plain && i === 0) {
          return (
            <section key={section.key} className="mb-3" data-testid={testId} data-category="">
              {render(section.items)}
            </section>
          );
        }
        const open = !folded.includes(section.key);
        return (
          <section key={section.key} className="mb-3" data-testid={testId} data-category={section.name}>
            <button
              type="button"
              className="btn btn-link text-reset text-decoration-none p-0 mb-2 d-flex align-items-center gap-1"
              onClick={() => toggle(section.key)}
              aria-expanded={open}
              data-testid={`${testId}-toggle`}
            >
              {open ? <IconChevronDown size={18} /> : <IconChevronRight size={18} />}
              <h3 className="mb-0">{section.name}</h3>
              <span className="badge bg-secondary-lt ms-1">{section.items.length}</span>
            </button>
            {open && render(section.items)}
          </section>
        );
      })}
    </>
  );
}

const storageKey = (page: string) => `storm.folded-categories.${page}`;

function readFolded(page: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(page)) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  } catch {
    // Storage blocked or spoiled: every group open.
    return [];
  }
}

function writeFolded(page: string, folded: string[]): void {
  try {
    localStorage.setItem(storageKey(page), JSON.stringify(folded));
  } catch {
    // Storage blocked: the folding just isn't remembered.
  }
}
