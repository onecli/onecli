import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CIPHERTEXT_COLUMNS,
  EXTERNAL_SOURCE_CELLS,
  ciphertextOwner,
} from "./ciphertext-owners";

/**
 * The owner names are part of every sealed value's additional data, so they
 * are frozen. A table rename must not touch them: if this test fails, the
 * change would orphan stored values. The Rust twin pins the same strings
 * (`apps/gateway/crates/crypto/src/owners.rs`).
 */
describe("ciphertext owner names", () => {
  it("are pinned per kind", () => {
    expect(CIPHERTEXT_COLUMNS).toEqual({
      secret: { table: "secrets", column: "encrypted_value" },
      appConnection: { table: "app_connections", column: "credentials" },
      appConfig: { table: "app_configs", column: "credentials" },
      cliAuthSession: { table: "cli_auth_sessions", column: "key_ciphertext" },
      serviceVersion: { table: "item_versions", column: "encrypted_value" },
    });
  });

  it("the sealed JSON field names are the ones in the Rust file", () => {
    const rust = readFileSync(
      new URL(
        "../../../../apps/gateway/crates/crypto/src/owners.rs",
        import.meta.url,
      ),
      "utf8",
    );
    // Each constant, as the Rust file declares it.
    const declared = (name: string): string | undefined =>
      new RegExp(
        `pub const ${name}: Cell =\\s*external_source_field\\("([^"]+)"\\);`,
      ).exec(rust)?.[1];
    expect(rust).toContain('table: "vault_connections",');
    expect(EXTERNAL_SOURCE_CELLS).toEqual({
      onepasswordToken: {
        table: "vault_connections",
        column: declared("EXTERNAL_SOURCE_ONEPASSWORD_TOKEN"),
      },
      keepersecurityConfig: {
        table: "vault_connections",
        column: declared("EXTERNAL_SOURCE_KEEPERSECURITY_CONFIG"),
      },
      bitwardenPairing: {
        table: "vault_connections",
        column: declared("EXTERNAL_SOURCE_BITWARDEN_PAIRING"),
      },
    });
    // And pinned here too, so a change on both sides at once still fails.
    expect(EXTERNAL_SOURCE_CELLS.onepasswordToken.column).toBe(
      "connectionData.encrypted_service_account_token",
    );
    expect(EXTERNAL_SOURCE_CELLS.keepersecurityConfig.column).toBe(
      "connectionData.encrypted_ksm_config",
    );
    expect(EXTERNAL_SOURCE_CELLS.bitwardenPairing.column).toBe(
      "connectionData.encrypted",
    );
  });

  it("build the owner from the constants, never from input", () => {
    expect(ciphertextOwner("appConfig", "org_1", "row_1")).toEqual({
      orgId: "org_1",
      rowId: "row_1",
      table: "app_configs",
      column: "credentials",
    });
  });
});
