import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getAppPermissionDefinitions } from "./index";

/**
 * An app marked `getCanWrite` has a GET that runs code or changes data. The
 * gateway must know each of them by name: it gives the answer of an approved
 * read again without sending it, and lets a command approved on a read only
 * read, and both are wrong for such a GET
 * (`apps/gateway/crates/policy-engine/src/acting_reads.rs`).
 *
 * So marking another app fails here until the gateway says which of its GETs
 * act.
 */
describe("apps where a GET can act", () => {
  const marked = getAppPermissionDefinitions()
    .filter((definition) => definition.getCanWrite)
    .map((definition) => definition.provider)
    .sort();

  it("are the ones this test names", () => {
    expect(marked).toEqual(["aws", "aws-role", "salesforce", "vertex-ai"]);
  });

  it("each have their rule in the gateway", () => {
    const rust = readFileSync(
      new URL(
        "../../../../../apps/gateway/crates/policy-engine/src/acting_reads.rs",
        import.meta.url,
      ),
      "utf8",
    );
    // The providers the gateway's match names, as its arms spell them.
    const body = /match provider \{([\s\S]*?)\n {4}\}/.exec(rust)?.[1] ?? "";
    const named = [...body.matchAll(/"([a-z0-9-]+)"(?=[^\n]*=>)/g)]
      .map((found) => found[1])
      .sort();
    expect(named).toEqual(marked);
  });
});
