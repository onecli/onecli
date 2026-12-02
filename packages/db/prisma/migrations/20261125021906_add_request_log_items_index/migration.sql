-- Built CONCURRENTLY so writes to request_logs keep flowing during the build.
-- CONCURRENTLY cannot run in a transaction: Prisma only skips the wrapping
-- transaction for a single-statement migration, so this file must stay one
-- statement. If a build fails it leaves an INVALID index that IF NOT EXISTS
-- would accept: drop it with DROP INDEX CONCURRENTLY IF EXISTS
-- "request_logs_item_ids_idx", then `prisma migrate resolve --rolled-back`
-- this migration and deploy again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "request_logs_item_ids_idx" ON "request_logs" USING GIN ("item_ids");
