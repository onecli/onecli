import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getAppPermissionDefinitions } from "./index";

// The MCP `read` tool promises a chat app that it changes nothing, so on an
// app where a GET can write or run code it sends none of the GETs that do
// (`readThatActs`), and knows the app by these hosts. They are the
// gateway's to say: it adds an app's credential on its own host rules. A
// host missing here is one where `read` sends every GET. MUTATION-PROOF:
// add or remove a host on either side and this fails.

const GATEWAY_APPS = readFileSync(
  fileURLToPath(
    new URL(
      "../../../../../apps/gateway/crates/apps/src/lib.rs",
      import.meta.url,
    ),
  ),
  "utf8",
);

/**
 * The gateway's host rules of one app, as the catalog writes hosts. None
 * for an app whose rules are not written in its own block.
 */
const gatewayHosts = (provider: string): string[] => {
  const rules = new RegExp(
    `AppProvider \\{\\n {8}provider: "${provider}",(?:(?!AppProvider \\{)[\\s\\S])*?\\n {8}host_rules: &\\[([\\s\\S]*?)\\n {8}\\}?\\],`,
  ).exec(GATEWAY_APPS)?.[1];
  if (rules === undefined) return [];
  return [...rules.matchAll(/HostPattern::(Exact|Suffix)\("([^"]+)"\)/g)].map(
    // A suffix matches a host strictly longer than it, as one `*` does.
    ([, kind, host]) => (kind === "Suffix" ? `*${host}` : `${host}`),
  );
};

const marked = getAppPermissionDefinitions().filter(
  (definition) => definition.getCanWrite,
);

describe("the hosts of an app where a GET can change data", () => {
  it("covers the apps that are marked", () => {
    expect(marked.map((definition) => definition.provider).sort()).toEqual([
      "aws",
      "aws-role",
      "salesforce",
      "vertex-ai",
    ]);
  });

  it.each(marked.map((definition) => [definition.provider, definition]))(
    "%s: every host the gateway adds its credential on, and no other",
    (provider, definition) => {
      const hosts = gatewayHosts(provider);
      expect(hosts.length).toBeGreaterThan(0);
      expect([...(definition.getCanWrite?.hosts ?? [])].sort()).toEqual(
        [...new Set(hosts)].sort(),
      );
    },
  );
});
