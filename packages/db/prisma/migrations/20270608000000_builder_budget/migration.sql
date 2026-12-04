-- M72-T5: what a builder message and a builder chat may cost, in USD; null: the default. Nothing stored changes: the
-- token limit stays, for models without a price.
ALTER TABLE "UserSettings" ADD COLUMN "builderMessageMaxUsd" DECIMAL(10,2);
ALTER TABLE "UserSettings" ADD COLUMN "builderChatMaxUsd" DECIMAL(10,2);
