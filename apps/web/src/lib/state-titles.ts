import { editAppSource } from "@realentity/storm-shared";
import { isMap } from "yaml";

/**
 * M74-T4b2: a state's own title in its stage's `titles` (what people read for it); empty removes it, and `titles`
 * when none is left.
 */
export function setStateTitle(source: string, type: string, state: string, title: string): string {
  return editAppSource(source, (document) => {
    const stages = document.getIn(["types", type, "stages"], true);
    if (!isMap(stages)) throw new Error(`${type} has no stages`);
    const value = title.trim();
    if (!value) {
      document.deleteIn(["types", type, "stages", "titles", state]);
      const titles = stages.get("titles", true);
      if (isMap(titles) && titles.items.length === 0) stages.delete("titles");
      return;
    }
    if (!isMap(stages.get("titles", true))) {
      const titles = document.createNode({});
      titles.flow = true;
      stages.set("titles", titles);
    }
    document.setIn(["types", type, "stages", "titles", state], value);
  });
}
