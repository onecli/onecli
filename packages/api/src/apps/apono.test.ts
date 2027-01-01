import { describe, expect, it } from "vitest";
import { apono } from "./apono";
import { aponoPermissions } from "./app-permissions/apono";
import { catalogToolsFor } from "../testing/catalog-tools";

const toolsFor = catalogToolsFor(aponoPermissions);
const API_HOST = "api.apono.io";

describe("Apono permission catalog", () => {
  it.each([
    [
      "GET",
      "/api/user/v1/available-access/bundles",
      ["list_available_bundles"],
    ],
    [
      "GET",
      "/api/user/v1/available-access/entitlements",
      ["list_available_entitlements"],
    ],
    ["GET", "/api/user/v4/access-requests", ["list_access_requests"]],
  ])("%s %s → %j", (method, path, expected) => {
    expect(toolsFor(method, API_HOST, path)).toEqual(expected);
  });

  it.each([
    ["GET", "/api/admin/v4/integrations"],
    ["GET", "/api/admin/v3/connectors"],
    ["POST", "/api/user/v4/access-requests"],
    ["GET", "/api/user/v4/access-requests/request-1"],
    ["GET", "/api/user/v1/available-access/bundles/unlisted"],
  ])("leaves %s %s outside the catalog", (method, path) => {
    expect(toolsFor(method, API_HOST, path)).toEqual([]);
  });

  it("keeps unlisted reads held for this IAM provider", () => {
    expect(aponoPermissions.unlistedReads).toBeUndefined();
  });

  it("accepts an end-user token without a connect-time probe", () => {
    const method = apono.connectionMethod;
    if (method.type !== "api_key") throw new Error("Apono must use an API key");
    expect(method.fields[0]).toMatchObject({
      name: "apiKey",
      label: "End-user API token",
      secret: true,
      helpUrl: "https://portal.apono.io/api-tokens",
    });
    expect(method.resolveMetadata).toBeUndefined();
  });
});
