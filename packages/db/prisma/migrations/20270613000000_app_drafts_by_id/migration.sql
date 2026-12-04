-- M72-T10: a new App's draft is its chat's, by id, never found by its name: two chats may each draft a new App of
-- the same name, and the second to be saved is refused (the name is then another App's).
DROP INDEX "AppDrafts_userId_name_new_open_key";
