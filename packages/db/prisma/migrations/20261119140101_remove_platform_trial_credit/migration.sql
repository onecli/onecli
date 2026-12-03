-- The platform Anthropic trial credit is retired: the gateway no longer
-- injects a platform key, and nothing reads its spend ledger. Its rows are
-- keyed by the sentinel secret id `platform:anthropic` (never a real
-- secrets.id, which is a UUID), attributed to `user:<id>` subjects.
DELETE FROM "budget_spends" WHERE "secret_id" = 'platform:anthropic';
