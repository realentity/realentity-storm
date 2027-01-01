-- M82-T1: the Design right on an access token (Storm's steps, formats and the App file check, through /api/v1 and MCP).
ALTER TABLE "AccessTokens" ADD COLUMN "design" BOOLEAN NOT NULL DEFAULT false;
