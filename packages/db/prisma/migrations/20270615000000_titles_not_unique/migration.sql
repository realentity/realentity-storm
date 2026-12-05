-- M74-T2c1 (everything by id): an App's and a pipeline's name is its title, what people read, and may repeat. What
-- text names them by is their acronym, unique in its scope (20270614000000_acronyms); so their names no longer need to
-- be unique: an App installed twice may keep its title.

DROP INDEX "Apps_userId_name_key";
DROP INDEX "Pipelines_userId_name_saved_key";
