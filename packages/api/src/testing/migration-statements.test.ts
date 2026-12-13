import { describe, expect, it } from "vitest";
import { migrationStatements } from "./migration-statements";

describe("migrationStatements", () => {
  it("gives one entry per statement and drops comment lines", () => {
    const sql = [
      "-- Why this table exists; not a statement.",
      'CREATE TABLE "a" ("id" TEXT);',
      "",
      "  -- An indented comment.",
      'ALTER TABLE "a"',
      '  ADD COLUMN "b" TEXT;',
    ].join("\n");

    expect(migrationStatements(sql)).toEqual([
      'CREATE TABLE "a" ("id" TEXT)',
      'ALTER TABLE "a"\n  ADD COLUMN "b" TEXT',
    ]);
  });

  it("keeps a DO block whole", () => {
    const block = [
      "DO $$",
      "BEGIN",
      '  IF EXISTS (SELECT 1 FROM "a") THEN',
      "    RAISE EXCEPTION 'refused';",
      "  END IF;",
      "END $$",
    ].join("\n");

    expect(
      migrationStatements(`SET LOCAL lock_timeout = '5s';\n${block};`),
    ).toEqual(["SET LOCAL lock_timeout = '5s'", block]);
  });

  it("gives nothing for a file of comments", () => {
    expect(migrationStatements("-- one\n-- two\n")).toEqual([]);
  });
});
