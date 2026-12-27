-- Keep existing message IDs and content unchanged. Old approvals use their ID
-- as a cursor. Late approvals must advance beyond the public high-water mark.
BEGIN;
ALTER TABLE "Message" ADD COLUMN "clientMessageId" UUID, ADD COLUMN "publicationId" INTEGER;
CREATE UNIQUE INDEX "Message_matchId_userId_clientMessageId_key"
  ON "Message" ("matchId", "userId", "clientMessageId");
CREATE SEQUENCE "Message_publication_seq" AS INTEGER OWNED BY "Message"."publicationId";
SELECT setval('"Message_publication_seq"', COALESCE(MAX(id), 0) + 1, false) FROM "Message";

CREATE FUNCTION assign_chat_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."moderationStatus" = 'approved' AND
      (TG_OP = 'INSERT' OR OLD."moderationStatus" <> 'approved') THEN
    -- Serialize only publications for this match. Never lock the scoring row.
    PERFORM pg_advisory_xact_lock(1263683661, hashtext(NEW."matchId"));
    NEW."publicationId" := nextval('"Message_publication_seq"');
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER assign_chat_publication
  BEFORE INSERT OR UPDATE OF "moderationStatus" ON "Message"
  FOR EACH ROW EXECUTE FUNCTION assign_chat_publication();

CREATE INDEX "Message_published_idx" ON "Message" ("matchId", COALESCE("publicationId", id))
  WHERE "moderationStatus" = 'approved';
COMMIT;
