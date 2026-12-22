#!/bin/sh
set -e

# One-shot database migration runner, baked into the dedicated migrations
# image (docker/migrations.Dockerfile). The compose `migrations` service
# (self-host) and any managed deployment's migration job run this to completion before
# any serving container starts — the servers themselves never migrate.
#
# DATABASE_URL may be preset, or assembled from DB_* parts (a deployment may
# inject DB_HOST plus DB_USERNAME/DB_PASSWORD separately; the
# password is URL-encoded because managed-database passwords can contain special
# characters).
if [ -z "$DATABASE_URL" ] && [ -n "$DB_HOST" ]; then
  ENCODED_PASSWORD=$(node -e 'process.stdout.write(encodeURIComponent(process.env.DB_PASSWORD ?? ""))')
  export DATABASE_URL="postgresql://${DB_USERNAME}:${ENCODED_PASSWORD}@${DB_HOST}:${DB_PORT:-5432}/${DB_NAME:-onecli}"
fi

# PRISMA_CMD / PRISMA_SCHEMA exist solely so the test suite can run this
# script against a stubbed CLI (scripts/migrate-sh.test.mjs).
PRISMA="${PRISMA_CMD:-node /app/packages/db/node_modules/prisma/build/index.js}"
SCHEMA="${PRISMA_SCHEMA:-/app/packages/db/prisma/schema.prisma}"

# The one migration that can refuse a database: its guard runs first and
# raises before it changes anything, with "Nothing was changed." in its
# words. It is also the one that gives up on a busy table (its 5 second lock
# timeout), and the one the database may stop to break a deadlock with a
# request of the release still running. Each time it changed nothing: it is
# one transaction. The migrations before it in the same run are applied and
# stay, as in any run that stops part way. One of them gives the vaults the
# 3.0 move skipped, which nobody can use, an empty access profile.
GUARDED_MIGRATION="20261207194257_services_agent_sessions"

echo "Applying database migrations..."
if OUTPUT=$($PRISMA migrate deploy --schema "$SCHEMA" 2>&1); then
  echo "$OUTPUT"
  echo "Database migrations applied."
  exit 0
fi
echo "$OUTPUT"

case "$OUTPUT" in
  *P3005*)
    # P3005 only: a non-empty database without a _prisma_migrations table — a
    # pre-migration-history install. Baseline 0_init as applied, then deploy
    # the rest. Any other failure (a failed migration row, bad credentials,
    # drift) must surface loudly, never be auto-"repaired".
    echo "Existing schema without migration history (P3005) — baselining 0_init..."
    $PRISMA migrate resolve --applied 0_init --schema "$SCHEMA"
    $PRISMA migrate deploy --schema "$SCHEMA"
    ;;
  *"services_agent_sessions: "*"Nothing was changed."*)
    # The guard refused this database, so this migration touched no table
    # or row (it is one transaction and the guard is its first statement).
    # Prisma still marks the attempt as failed, and that mark alone would
    # stop the release before this one from starting: the way out the
    # guard's message gives. Take the mark off. This is not a repair: the
    # migration has nothing to repair.
    echo "The services step refused this database and changed nothing. Clearing its failed mark..."
    $PRISMA migrate resolve --rolled-back "$GUARDED_MIGRATION" --schema "$SCHEMA"
    {
      echo ""
      echo "This database cannot be upgraded yet. The services step changed"
      echo "nothing, and its failed mark is cleared: the release you ran before"
      echo "starts as it did."
      echo "The reason, and what to do first, is the line above that starts"
      echo "\"services_agent_sessions:\"."
    } >&2
    exit 1
    ;;
  *"Migration name: $GUARDED_MIGRATION"*"Database error code: 55P03"*)
    # The database's own code for "gave up waiting for a lock" (55P03): the
    # migration waits 5 seconds for each table and no longer, so a busy
    # database fails it instead of stalling every request behind it. It is
    # one transaction, so nothing was changed. Prisma's failed mark would
    # refuse every later try (P3009), and running again is the whole cure,
    # so the mark comes off. Only for this migration, and only for this
    # code: any other failure stays for a person to read.
    echo "The database was busy and the services step changed nothing. Clearing its failed mark..."
    $PRISMA migrate resolve --rolled-back "$GUARDED_MIGRATION" --schema "$SCHEMA"
    {
      echo ""
      echo "The database was busy: the services step could not get a table"
      echo "within 5 seconds and stopped. It changed nothing, and its failed"
      echo "mark is cleared. Run it again, at a quieter moment if it happens twice:"
      echo "  docker compose up -d"
    } >&2
    exit 1
    ;;
  *"Migration name: $GUARDED_MIGRATION"*"Database error code: 40P01"*)
    # The database's own code for "deadlock detected" (40P01): the migration
    # and a request of the release still running each held a table the
    # other asked for, and the database stopped the migration to free them.
    # It is one transaction, so nothing was changed. As with a busy table,
    # the failed mark would refuse every later try (P3009) and running again
    # is the whole cure, so the mark comes off. Only for this migration, and
    # only for this code.
    echo "The services step was stopped by a deadlock and changed nothing. Clearing its failed mark..."
    $PRISMA migrate resolve --rolled-back "$GUARDED_MIGRATION" --schema "$SCHEMA"
    {
      echo ""
      echo "The services step met another request in the database, each waiting"
      echo "for a table the other held, and the database stopped the step."
      echo "It changed nothing, and its failed mark is cleared."
      echo "It is safe to run it again:"
      echo "  docker compose up -d"
    } >&2
    exit 1
    ;;
  *)
    {
      echo ""
      echo "Database migration failed — not attempting automatic repair."
      echo "Dependent services will not start until this is resolved."
      echo "  Inspect: docker compose logs migrations"
      echo "  Retry:   docker compose up -d"
      echo "A previously failed migration (P3009) needs manual resolution:"
      echo "  https://www.prisma.io/docs/orm/prisma-migrate/workflows/patching-and-hotfixing"
    } >&2
    exit 1
    ;;
esac
