-- M74-T4a (everything by id): an App's data types, their fields and their stages' states get ids. Each holds its
-- acronym, the key its App's text names it by (unique in its scope, never changed), and its title, what people read.
-- They follow the App's current version: each save gives a new acronym a new id, keeps a kept one's, and deletes one
-- removed, for good.
--
-- The saved Apps get theirs from their current versions' definitions: a type's title is its name, a field's its label
-- (else its name), a state's itself.

-- CreateTable
CREATE TABLE "AppTypes" (
    "typeId" UUID NOT NULL,
    "appId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppTypes_pkey" PRIMARY KEY ("typeId")
);

-- CreateTable
CREATE TABLE "AppFields" (
    "fieldId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppFields_pkey" PRIMARY KEY ("fieldId")
);

-- CreateTable
CREATE TABLE "AppStates" (
    "stateId" UUID NOT NULL,
    "typeId" UUID NOT NULL,
    "acronym" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dateCreated" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dateUpdated" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AppStates_pkey" PRIMARY KEY ("stateId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AppTypes_appId_acronym_key" ON "AppTypes"("appId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "AppFields_typeId_acronym_key" ON "AppFields"("typeId", "acronym");

-- CreateIndex
CREATE UNIQUE INDEX "AppStates_typeId_acronym_key" ON "AppStates"("typeId", "acronym");

-- AddForeignKey
ALTER TABLE "AppTypes" ADD CONSTRAINT "AppTypes_appId_fkey" FOREIGN KEY ("appId") REFERENCES "Apps"("appId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppFields" ADD CONSTRAINT "AppFields_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppStates" ADD CONSTRAINT "AppStates_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "AppTypes"("typeId") ON DELETE CASCADE ON UPDATE CASCADE;

-- The saved Apps' types, fields and states, from their current versions.
INSERT INTO "AppTypes" ("typeId", "appId", "acronym", "title", "dateUpdated")
SELECT gen_random_uuid(), a."appId", t.key, t.key, CURRENT_TIMESTAMP
FROM "Apps" a
JOIN "AppVersions" v ON v."appVersionId" = a."currentVersionId"
CROSS JOIN LATERAL jsonb_each(COALESCE(v."definition" -> 'types', '{}'::jsonb)) AS t(key, value);

INSERT INTO "AppFields" ("fieldId", "typeId", "acronym", "title", "dateUpdated")
SELECT gen_random_uuid(), ty."typeId", f.key, COALESCE(NULLIF(f.value ->> 'label', ''), f.key), CURRENT_TIMESTAMP
FROM "AppTypes" ty
JOIN "Apps" a ON a."appId" = ty."appId"
JOIN "AppVersions" v ON v."appVersionId" = a."currentVersionId"
CROSS JOIN LATERAL jsonb_each(COALESCE(v."definition" -> 'types' -> ty."acronym" -> 'fields', '{}'::jsonb)) AS f(key, value);

INSERT INTO "AppStates" ("stateId", "typeId", "acronym", "title", "dateUpdated")
SELECT gen_random_uuid(), ty."typeId", s.state, s.state, CURRENT_TIMESTAMP
FROM "AppTypes" ty
JOIN "Apps" a ON a."appId" = ty."appId"
JOIN "AppVersions" v ON v."appVersionId" = a."currentVersionId"
CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(v."definition" -> 'types' -> ty."acronym" -> 'stages' -> 'states', '[]'::jsonb)) AS s(state);
