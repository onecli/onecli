import { describe, expect, it } from "vitest";
import { xPermissions } from "./x";
import { allGroupTools, hostPatternsOf, methodsOf } from "./types";
import { hostMatches, pathMatches } from "../../lib/path-match";

const matchingTools = (method: string, host: string, path: string): string[] =>
  xPermissions.groups
    .flatMap((group) => allGroupTools(group))
    .filter(
      (tool) =>
        methodsOf(tool).includes(method) &&
        hostPatternsOf(tool).some((pattern) => hostMatches(host, pattern)) &&
        pathMatches(path, tool.pathPattern),
    )
    .map((tool) => tool.id);

describe("one DM conversation's events have their own permission", () => {
  it.each([
    [
      "GET",
      "api.x.com",
      "/2/dm_conversations/123-456/dm_events",
      ["list_dm_conversation_events"],
    ],
    ["GET", "api.x.com", "/2/dm_events", ["list_dm_events"]],
    ["POST", "api.x.com", "/2/dm_conversations/123-456/messages", ["send_dm"]],
    ["POST", "api.x.com", "/2/dm_conversations/123-456/dm_events", []],
    ["GET", "api.x.com", "/2/dm_conversations/123-456/messages", []],
    ["GET", "example.com", "/2/dm_conversations/123-456/dm_events", []],
  ])("%s %s%s -> %j", (method, host, path, expected) => {
    expect(matchingTools(method, host, path)).toEqual(expected);
  });
});
