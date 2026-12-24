CREATE TABLE "InningsSummary" (
    "id" SERIAL NOT NULL,
    "matchId" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "inningsNumber" INTEGER NOT NULL,
    "inningsId" INTEGER NOT NULL,
    "highlights" JSONB NOT NULL,
    "source" "CommentarySource" NOT NULL,
    "fallbackReason" TEXT,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InningsSummary_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "InningsSummary_inningsId_key" ON "InningsSummary"("inningsId");
CREATE UNIQUE INDEX "InningsSummary_matchId_cycle_inningsNumber_key" ON "InningsSummary"("matchId", "cycle", "inningsNumber");
CREATE INDEX "InningsSummary_matchId_cycle_idx" ON "InningsSummary"("matchId", "cycle");

ALTER TABLE "InningsSummary"
  ADD CONSTRAINT "InningsSummary_inningsId_fkey"
  FOREIGN KEY ("inningsId") REFERENCES "Innings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
