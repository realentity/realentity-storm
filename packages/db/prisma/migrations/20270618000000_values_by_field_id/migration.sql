-- M74-T5b2 (everything by id): a data item's values, the user's values, its stage and its stage dates by the ids of
-- their fields and states, no longer by their acronyms. What no field names (keys the type doesn't have, and what holds
-- them) is kept as it came, in "extra" (what pipelines wrote) and "mineExtra" (the user's): read back, a data item is
-- exactly what was written. The ids are those M74-T4a gave the fields and states of each App's current version.
--
-- The same rule as toStored (packages/shared/src/stored-values.ts): each field's value under its id, a field deeper in
-- another's object first; what held only fields goes with them. A stage date of a state the type doesn't have any more
-- goes (a state removed is gone for good); a stage it doesn't have can't be (an App's save is refused while data items
-- are in a state it removes, M72-T7e).

CREATE FUNCTION "storm_t5b2_stored"(value jsonb, type_id uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  f record;
  rest jsonb := COALESCE(value, '{}'::jsonb);
  by_id jsonb := '{}'::jsonb;
  path text[];
  found jsonb;
  holder jsonb;
BEGIN
  FOR f IN
    SELECT "fieldId", "acronym" FROM "AppFields" WHERE "typeId" = type_id
    ORDER BY cardinality(string_to_array("acronym", '.')) DESC, "acronym" COLLATE "C"
  LOOP
    path := string_to_array(f."acronym", '.');
    found := rest #> path;
    CONTINUE WHEN found IS NULL;
    by_id := by_id || jsonb_build_object(f."fieldId"::text, found);
    rest := rest #- path;
    -- What held only this field goes too.
    FOR depth IN REVERSE cardinality(path) - 1 .. 1 LOOP
      holder := rest #> path[1:depth];
      EXIT WHEN holder IS NULL OR holder <> '{}'::jsonb;
      rest := rest #- path[1:depth];
    END LOOP;
  END LOOP;
  RETURN jsonb_build_object('byId', by_id, 'extra', rest);
END $$;

ALTER TABLE "DataEntities" ADD COLUMN "extra" JSONB NOT NULL DEFAULT '{}', ADD COLUMN "mineExtra" JSONB NOT NULL DEFAULT '{}', ADD COLUMN "stageId" UUID;

-- Values and the user's values by their fields' ids, the rest as it came.
UPDATE "DataEntities" SET
  "value" = "storm_t5b2_stored"("value", "typeId") -> 'byId',
  "extra" = "storm_t5b2_stored"("value", "typeId") -> 'extra',
  "mine" = "storm_t5b2_stored"("mine", "typeId") -> 'byId',
  "mineExtra" = "storm_t5b2_stored"("mine", "typeId") -> 'extra';

-- The stage and the stage dates by their states' ids.
UPDATE "DataEntities" d SET "stageId" = s."stateId" FROM "AppStates" s WHERE s."typeId" = d."typeId" AND s."acronym" = d."stage";
UPDATE "DataEntities" d SET "stageDates" = COALESCE(
  (SELECT jsonb_object_agg(s."stateId"::text, e.value) FROM jsonb_each(d."stageDates") e JOIN "AppStates" s ON s."typeId" = d."typeId" AND s."acronym" = e.key),
  '{}'::jsonb
);
ALTER TABLE "DataEntities" DROP COLUMN "stage";
-- A state with data items in it isn't removed (NO ACTION: checked as the statement ends, so an App's deletion, which
-- takes both, goes through).
ALTER TABLE "DataEntities" ADD CONSTRAINT "DataEntities_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "AppStates"("stateId") ON DELETE NO ACTION ON UPDATE CASCADE;

DROP FUNCTION "storm_t5b2_stored"(jsonb, uuid);
