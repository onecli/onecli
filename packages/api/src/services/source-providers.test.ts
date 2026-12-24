import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SOURCE_PROVIDERS, sourceCapabilities } from "./source-providers";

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
    expect(names).toEqual(["bitwarden", "keepersecurity", "onepassword"]);
    expect(Object.keys(SOURCE_PROVIDERS).sort()).toEqual(names);
  });

  it("1Password is browsed and Bitwarden is searched", () => {
    expect(sourceCapabilities("onepassword")).toEqual({
      browse: true,
      search: false,
    });
    expect(sourceCapabilities("bitwarden")).toEqual({
      browse: false,
      search: true,
    });
  });

  it("Keeper is browsed, records then fields", () => {
    expect(sourceCapabilities("keepersecurity")).toEqual({
      browse: true,
      search: false,
    });
  });

  it("a provider the table does not know can do nothing", () => {
    const none = { browse: false, search: false };
    expect(sourceCapabilities("another-manager")).toEqual(none);
    // A name every object has is not a provider.
    expect(sourceCapabilities("toString")).toEqual(none);
  });
});
