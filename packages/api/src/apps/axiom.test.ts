import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { getAppPermissionDefinition } from "./app-permissions";
import { getApp } from "./registry";

const core = "api.axiom.co";
const us = "us-east-1.aws.edge.axiom.co";
const eu = "eu-central-1.aws.edge.axiom.co";
const matches = (tool: string, host: string, method: string, path: string) =>
  appTargetMatches(
    { host, method, path, hasInjections: true, isLlmHost: false },
    "axiom",
    [tool],
    null,
    false,
  );

describe("Axiom", () => {
  it("registers one secret token and both catalog icons", () => {
    const app = getApp("axiom");
    expect(app?.connectionMethod).toMatchObject({
      type: "api_key",
      fields: [{ name: "apiKey", secret: true }],
    });
    for (const icon of [app?.icon, app?.darkIcon]) {
      expect(icon).toMatch(/^\/icons\/axiom/);
      expect(
        existsSync(
          new URL(`../../../../apps/web/public${icon}`, import.meta.url),
        ),
      ).toBe(true);
    }
  });

  it.each([
    ["list_datasets", core, "GET", "/v2/datasets"],
    ["get_dataset", core, "GET", "/v2/datasets/logs"],
    ["list_dataset_fields", core, "GET", "/v2/datasets/logs/fields"],
    ["query_events", us, "POST", "/v1/query/_apl?format=tabular"],
    ["query_events", eu, "POST", "/v1/query/_apl?format=tabular"],
    ["query_batch", eu, "POST", "/v1/query/batch"],
  ])("matches read tool %s on %s", (tool, host, method, path) => {
    expect(matches(tool, host, method, path)).toBe(true);
  });

  it.each([
    [core, "POST", "/v2/datasets", "create_dataset"],
    [core, "PUT", "/v2/datasets/logs", "update_dataset"],
    [core, "DELETE", "/v2/datasets/logs", "delete_dataset"],
    [eu, "POST", "/v1/ingest/logs", "ingest_events"],
  ])("matches %s %s %s only in the write group", (host, method, path, tool) => {
    const readTools = getAppPermissionDefinition("axiom")?.groups.find(
      (group) => group.category === "read",
    )?.tools;
    expect(readTools?.length).toBeGreaterThan(0);
    for (const readTool of readTools ?? []) {
      expect(matches(readTool.id, host, method, path)).toBe(false);
    }
    expect(matches(tool, host, method, path)).toBe(true);
  });

  it.each([
    [eu, "/v1/query/_apl?format=tabular&saveAsKind=query"],
    [eu, "/v1/query/_apl?%73aveAsKind=query"],
    [core, "/v1/query/_apl"],
    ["cloud.axiom.co", "/v1/query/_apl"],
  ])("excludes requests outside the APL read tool on %s", (host, path) => {
    expect(matches("query_events", host, "POST", path)).toBe(false);
  });

  it("fences dataset reads to a single path segment", () => {
    expect(
      matches("get_dataset", core, "GET", "/v2/datasets/logs/fields"),
    ).toBe(false);
  });
});
