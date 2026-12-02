import { describe, expect, it } from "vitest";

import { withTodaysNames } from "./shipped-migration";

describe("withTodaysNames", () => {
  it("renames a retired table and its columns", () => {
    expect(
      withTodaysNames(
        `DELETE FROM "policy_rules_v2" r WHERE r."workspace_id" = 'a';`,
      ),
    ).toBe(`DELETE FROM "policy_rules" r WHERE r."vault_id" = 'a';`);
    expect(
      withTodaysNames(
        `SELECT "profile_id" FROM "agent_profiles" WHERE "agent_id" = 'a'`,
      ),
    ).toBe(
      `SELECT "access_profile_id" FROM "access_profile_agents" WHERE "agent_id" = 'a'`,
    );
  });

  it("keeps workspace_id on a table that still has it, statement by statement", () => {
    const sql = [
      `DELETE FROM "agents" WHERE "workspace_id" = 'a'`,
      `DELETE FROM "api_keys" WHERE "workspace_id" = 'a'`,
      `DELETE FROM "workspaces" WHERE "id" = 'a'`,
    ].join(";\n");
    expect(withTodaysNames(sql)).toBe(
      [
        `DELETE FROM "agents" WHERE "vault_id" = 'a'`,
        `DELETE FROM "api_keys" WHERE "workspace_id" = 'a'`,
        `DELETE FROM "vaults" WHERE "id" = 'a'`,
      ].join(";\n"),
    );
  });

  it("does not let a comment decide the exception", () => {
    const sql = `-- like "api_keys", but on agents\nDELETE FROM "agents" WHERE "workspace_id" = 'a'`;
    expect(withTodaysNames(sql)).toContain(`"vault_id" = 'a'`);
  });

  it("leaves other names, unquoted words and string values alone", () => {
    const sql = `UPDATE "managing_keys" SET "revoked_at" = now() WHERE "legacy_workspace_id" = 'workspace_id' AND scope = 'workspace'`;
    expect(withTodaysNames(sql)).toBe(sql);
  });
});
