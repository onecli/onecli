import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { getAppPermissionDefinition } from "./app-permissions";
import { getApp } from "./registry";

const core = "mailtrap.io";
const sandbox = "sandbox.api.mailtrap.io";
const transactional = "send.api.mailtrap.io";
const bulk = "bulk.api.mailtrap.io";
const messages = "/api/sandboxes/42/messages";
const matches = (tool: string, host: string, method: string, path: string) =>
  appTargetMatches(
    { host, method, path, hasInjections: true, isLlmHost: false },
    "mailtrap",
    [tool],
    null,
    false,
  );

describe("Mailtrap", () => {
  it("registers a secret token and both catalog icons", () => {
    const app = getApp("mailtrap");
    expect(app?.connectionMethod).toMatchObject({
      type: "api_key",
      fields: [{ name: "apiKey", secret: true }],
    });
    for (const icon of [app?.icon, app?.darkIcon]) {
      expect(icon).toMatch(/^\/icons\/mailtrap/);
      expect(
        existsSync(
          new URL(`../../../../apps/web/public${icon}`, import.meta.url),
        ),
      ).toBe(true);
    }
  });

  it.each([
    ["list_accounts", "/api/accounts"],
    ["list_sandbox_messages", messages],
    ["list_sandbox_messages", "/api/accounts/10/inboxes/42/messages"],
    ["read_sandbox_messages", `${messages}/7/body.txt`],
    ["read_sandbox_attachments", `${messages}/7/attachments/3`],
    ["read_email_logs", "/api/email_logs?account_id=10"],
  ])("matches %s only on the management API", (tool, path) => {
    expect(matches(tool, core, "GET", path)).toBe(true);
    expect(matches(tool, sandbox, "GET", path)).toBe(false);
    expect(matches(tool, core, "POST", path)).toBe(false);
  });

  it.each([
    [sandbox, "/api/send/42", "send_sandbox_email"],
    [sandbox, "/api/batch/42", "send_sandbox_email"],
    [transactional, "/api/send", "send_transactional_email"],
    [transactional, "/api/batch", "send_transactional_email"],
    [bulk, "/api/send", "send_bulk_email"],
    [bulk, "/api/batch", "send_bulk_email"],
  ])("uses a distinct send permission for %s POST %s", (host, path, tool) => {
    const tools = getAppPermissionDefinition("mailtrap")?.groups.flatMap(
      (group) => group.tools,
    );
    const matched = tools?.filter(({ id }) => matches(id, host, "POST", path));
    expect(matched?.map(({ id }) => id)).toEqual([tool]);
  });

  it("keeps forwarding, credential routes, and overbroad send paths out of the catalog", () => {
    const tools = getAppPermissionDefinition("mailtrap")?.groups.flatMap(
      (group) => group.tools,
    );
    expect(tools?.length).toBeGreaterThan(0);
    for (const { id } of tools ?? []) {
      expect(matches(id, core, "POST", `${messages}/7/forward`)).toBe(false);
      expect(matches(id, core, "GET", "/api/sandboxes/42")).toBe(false);
      expect(matches(id, core, "GET", "/api/api_tokens")).toBe(false);
      expect(matches(id, core, "POST", "/api/send")).toBe(false);
      expect(matches(id, sandbox, "POST", "/api/send")).toBe(false);
      expect(matches(id, sandbox, "POST", "/api/send/42/other")).toBe(false);
    }
  });
});
