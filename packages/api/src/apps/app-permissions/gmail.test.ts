import { describe, expect, it } from "vitest";
import { evaluateNew } from "../../services/policy-translation/evaluator";
import { permissionStack } from "../../testing/permission-stack";

const PROFILE = "profile-1";
const CONNECTION = "conn-1";

const historyOnly = permissionStack(
  { service: "never", tools: [{ tool: "list_history", level: "allow" }] },
  { profileId: PROFILE, connectionId: CONNECTION, provider: "gmail" },
);

const actionFor = (method: string, path: string) =>
  evaluateNew(historyOnly, {
    host: "gmail.googleapis.com",
    path,
    method,
    profileId: PROFILE,
    hasInjections: true,
    isLlmHost: false,
    winningConnectionId: CONNECTION,
  }).action;

describe("Gmail with only list_history allowed", () => {
  it.each([
    "/gmail/v1/users/me/history?startHistoryId=4242",
    "/gmail/v1/users/lea@example.com/history?startHistoryId=4242&labelId=INBOX",
  ])("allows GET %s", (path) => {
    expect(actionFor("GET", path)).toBe("allow");
  });

  it.each([
    ["POST", "/gmail/v1/users/me/history"],
    ["PUT", "/gmail/v1/users/me/history"],
    ["PATCH", "/gmail/v1/users/me/history"],
    ["DELETE", "/gmail/v1/users/me/history"],
    ["GET", "/gmail/v1/users/me/history/4242"],
    ["GET", "/gmail/v1/users/me/messages"],
  ])("blocks %s %s", (method, path) => {
    expect(actionFor(method, path)).toBe("block");
  });
});
