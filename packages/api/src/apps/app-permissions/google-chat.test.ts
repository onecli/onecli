import { describe, expect, it } from "vitest";
import { googleChatPermissions } from "./google-chat";
import { allGroupTools, methodsOf } from "./types";
import { pathMatches } from "../../lib/path-match";

const HOST = "workspaceevents.googleapis.com";

const matchingTools = (method: string, path: string): string[] =>
  googleChatPermissions.groups.flatMap((group) =>
    allGroupTools(group)
      .filter(
        (tool) =>
          tool.hostPattern === HOST &&
          methodsOf(tool).includes(method) &&
          pathMatches(path, tool.pathPattern),
      )
      .map((tool) => `${group.category}:${tool.id}`),
  );

describe("Workspace Events methods each resolve to one tool", () => {
  it.each([
    ["GET", "/v1/subscriptions?filter=x", "read:list_event_subscriptions"],
    ["GET", "/v1/subscriptions/s1", "read:get_event_subscription"],
    ["GET", "/v1/operations/o1", "read:get_event_operation"],
    ["GET", "/v1/operations/a/b", "read:get_event_operation"],
    ["POST", "/v1/subscriptions", "write:create_event_subscription"],
    ["PATCH", "/v1/subscriptions/s1", "write:update_event_subscription"],
    [
      "POST",
      "/v1/subscriptions/s1:reactivate",
      "write:reactivate_event_subscription",
    ],
    ["DELETE", "/v1/subscriptions/s1", "write:delete_event_subscription"],
  ])("%s %s -> %s", (method, path, expected) => {
    expect(matchingTools(method, path)).toEqual([expected]);
  });

  it.each([
    ["POST", "/v1/subscriptions/s1"],
    ["DELETE", "/v1/subscriptions"],
    ["DELETE", "/v1/operations/o1"],
  ])("no tool matches %s %s", (method, path) => {
    expect(matchingTools(method, path)).toEqual([]);
  });
});
