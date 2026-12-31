import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildFragmentBridgeHtml } from "./fragment-bridge";

/** Where the page sends a browser that landed on it with `hash`. */
const sentTo = (hash: string): string[] => {
  const script = /<script>([\s\S]*)<\/script>/.exec(
    buildFragmentBridgeHtml("token"),
  )?.[1];
  const visited: string[] = [];
  runInNewContext(script ?? "", {
    URLSearchParams,
    window: {
      location: {
        hash,
        pathname: "/v1/apps/trello/callback",
        replace: (to: string) => visited.push(to),
      },
    },
  });
  return visited;
};

describe("the page for a token in the URL fragment", () => {
  it.each([
    ["a token", "#token=abc123", "token=abc123"],
    // What Trello sends when the person says no.
    [
      "a refusal",
      "#token=&error=Token%20request%20rejected",
      "error=access_denied",
    ],
    ["neither", "", "error=no_token"],
  ])("comes back to the callback with %s", (_name, hash, query) => {
    expect(sentTo(hash)).toEqual([`/v1/apps/trello/callback?${query}`]);
  });
});
