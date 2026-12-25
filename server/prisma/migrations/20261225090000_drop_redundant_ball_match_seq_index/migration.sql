-- The unique constraint already creates an index with these columns in this
-- order. This duplicate non-unique index had no reads in pg_stat_user_indexes.
DROP INDEX IF EXISTS "Ball_matchId_seq_idx";
