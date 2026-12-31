import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SOURCE_PROVIDERS, canBrowse } from "./source-providers";

/**
 * The API has no type for a source's provider: the gateway writes the
 * column. So the table is held against the gateway's own names, read from
 * its source. A provider added there and not here fails this file.
 */
const CRATE = fileURLToPath(
  new URL(
    "../../../../apps/gateway/crates/external-source/src/",
    import.meta.url,
  ),
);

const gatewayProviders = (): string[] =>
  readdirSync(CRATE)
    .filter((file) => file.endsWith(".rs"))
    .flatMap((file) =>
      [
        ...readFileSync(`${CRATE}${file}`, "utf8").matchAll(
          /^(?:pub )?const PROVIDER: &str = "([^"]+)";$/gm,
        ),
      ].map((match) => match[1] ?? ""),
    )
    .sort();

describe("the source providers table", () => {
  it("names every provider the gateway pairs, and no other", () => {
    const names = gatewayProviders();
    // The read itself found them: an empty list would pass any table.
    expect(names).toEqual(["bitwarden", "onepassword"]);
    expect(Object.keys(SOURCE_PROVIDERS).sort()).toEqual(names);
  });

  it("both providers are browsed", () => {
    expect(["onepassword", "bitwarden"].map(canBrowse)).toEqual([true, true]);
  });

  it("a provider the table does not know is not", () => {
    expect(canBrowse("another-manager")).toBe(false);
    // A name every object has is not a provider.
    expect(canBrowse("toString")).toBe(false);
  });
});
