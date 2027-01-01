import { toolFactory, type AppPermissionDefinition } from "./types";

const tool = toolFactory("api.apono.io");
const USER_API = "/api/user";

// End-user tokens are required for `/api/user/`. Admin integration reads are
// excluded because their response schemas do not establish secret masking.
// The access-request POST is also omitted: the public docs do not expose its
// request body schema.
export const aponoPermissions: AppPermissionDefinition = {
  provider: "apono",
  groups: [
    {
      category: "read",
      tools: [
        tool(
          "list_available_bundles",
          "List available access bundles",
          "List access bundles available to the authenticated end user",
          `${USER_API}/v1/available-access/bundles`,
          ["GET"],
        ),
        tool(
          "list_available_entitlements",
          "List available entitlements",
          "List entitlements available to the authenticated end user",
          `${USER_API}/v1/available-access/entitlements`,
          ["GET"],
        ),
        tool(
          "list_access_requests",
          "List access requests",
          "List the authenticated end user's access requests",
          `${USER_API}/v4/access-requests`,
          ["GET"],
        ),
      ],
    },
  ],
};
