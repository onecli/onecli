import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SOURCE_PROVIDERS,
  sessionsCanListSource,
  sourceProviderName,
} from "./source-providers";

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
          /^const PROVIDER: &str = "([^"]+)";$/gm,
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

  it("a session can list Bitwarden, and not 1Password or Keeper", () => {
    expect(sessionsCanListSource("bitwarden")).toBe(true);
    expect(sessionsCanListSource("onepassword")).toBe(false);
    expect(sessionsCanListSource("keepersecurity")).toBe(false);
    expect(sourceProviderName("keepersecurity")).toBe("Keeper Security");
  });

  it("a provider the table does not know cannot be listed, and keeps its stored name", () => {
    expect(sessionsCanListSource("another-manager")).toBe(false);
    expect(sourceProviderName("another-manager")).toBe("another-manager");
    // A name every object has is not a provider.
    expect(sessionsCanListSource("toString")).toBe(false);
    expect(sourceProviderName("onepassword")).toBe("1Password");
  });
});
