CREATE TYPE "CommentarySource" AS ENUM ('ai', 'fallback');

ALTER TABLE "Ball"
  ADD COLUMN "commentarySource" "CommentarySource",
  ADD COLUMN "commentaryFallbackReason" TEXT,
  ADD COLUMN "commentaryGeneratedAt" TIMESTAMP(3);
