import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REFRESH_LOCK_PREFIX } from "./refresh-lock";

/**
 * The pass and the gateway must take the SAME lock, or the pass protects
 * nothing. The name is written twice, here and in Rust, so this test reads
 * the Rust file.
 */
describe("the refresh lock's name", () => {
  it("is the one the gateway hashes", () => {
    const rust = readFileSync(
      new URL(
        "../../../../../apps/gateway/crates/db/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    expect(rust).toContain(
      `pg_advisory_xact_lock(hashtextextended('${REFRESH_LOCK_PREFIX}' || $1, 0))`,
    );
  });

  it("is pinned here too", () => {
    expect(REFRESH_LOCK_PREFIX).toBe("app-connection-refresh:");
  });
});
