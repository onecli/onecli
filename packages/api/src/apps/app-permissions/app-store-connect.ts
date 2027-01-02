import { toolFactory, type AppPermissionDefinition } from "./types";

const tool = toolFactory("api.appstoreconnect.apple.com");

// App Store Connect also serves provisioning certificates, profiles, and user
// management under `/v1/`, so `unlistedReads` stays unset (held in catalog tests).
// Single-item routes end in `*/` so they match exactly one ID segment.
export const appStoreConnectPermissions: AppPermissionDefinition = {
  provider: "app-store-connect",
  groups: [
    {
      category: "read",
      tools: [
        tool(
          "list_apps",
          "List apps",
          "List apps in App Store Connect",
          "/v1/apps",
          ["GET"],
        ),
        tool("get_app", "Get app", "Read metadata for one app", "/v1/apps/*/", [
          "GET",
        ]),
        tool(
          "list_builds",
          "List TestFlight builds",
          "List uploaded builds in App Store Connect",
          "/v1/builds",
          ["GET"],
        ),
        tool(
          "get_build",
          "Get TestFlight build",
          "Read details and processing state for one build",
          "/v1/builds/*/",
          ["GET"],
        ),
        tool(
          "list_app_store_versions",
          "List App Store versions",
          "List App Store versions for an app",
          "/v1/apps/*/appStoreVersions",
          ["GET"],
        ),
        tool(
          "get_app_store_version",
          "Get App Store version",
          "Read metadata for one App Store version",
          "/v1/appStoreVersions/*/",
          ["GET"],
        ),
        tool(
          "list_beta_groups",
          "List TestFlight beta groups",
          "List TestFlight beta testing groups",
          "/v1/betaGroups",
          ["GET"],
        ),
        tool(
          "list_beta_testers",
          "List TestFlight beta testers",
          "List TestFlight beta testers",
          "/v1/betaTesters",
          ["GET"],
        ),
      ],
    },
    {
      category: "write",
      tools: [
        tool(
          "create_app_store_version",
          "Create App Store version",
          "Create a new App Store version for an app",
          "/v1/appStoreVersions",
          ["POST"],
        ),
        tool(
          "update_app_store_version",
          "Update App Store version",
          "Update attributes of an App Store version",
          "/v1/appStoreVersions/*/",
          ["PATCH"],
        ),
        tool(
          "submit_app_store_version",
          "Submit App Store version",
          "Submit an App Store version for App Review",
          "/v1/appStoreVersionSubmissions",
          ["POST"],
        ),
        tool(
          "create_beta_tester",
          "Invite TestFlight beta tester",
          "Create and invite a TestFlight beta tester",
          "/v1/betaTesters",
          ["POST"],
        ),
        tool(
          "update_beta_group",
          "Update TestFlight beta group",
          "Update settings for a TestFlight beta group",
          "/v1/betaGroups/*/",
          ["PATCH"],
        ),
        tool(
          "delete_beta_tester",
          "Delete TestFlight beta tester",
          "Remove a TestFlight beta tester",
          "/v1/betaTesters/*/",
          ["DELETE"],
        ),
      ],
    },
  ],
};
