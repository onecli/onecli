import { toolFactory, type AppPermissionDefinition } from "./types";

const core = toolFactory("api.axiom.co");
const edge = toolFactory("us-east-1.aws.edge.axiom.co", [
  "eu-central-1.aws.edge.axiom.co",
]);

export const axiomPermissions: AppPermissionDefinition = {
  provider: "axiom",
  groups: [
    {
      category: "read",
      tools: [
        core(
          "list_datasets",
          "List datasets",
          "List accessible datasets",
          "/v2/datasets",
          ["GET"],
        ),
        core(
          "get_dataset",
          "Get dataset",
          "Read a dataset's metadata",
          "/v2/datasets/*/",
          ["GET"],
        ),
        core(
          "list_dataset_fields",
          "List dataset fields",
          "Read field names, types, and descriptions",
          "/v2/datasets/*/fields",
          ["GET"],
          ["/v2/datasets/*/fields/*/"],
        ),
        {
          ...edge(
            "query_events",
            "Query logs and traces",
            "Run an APL query against an event dataset",
            "/v1/query/_apl",
            ["POST"],
          ),
          // Axiom can save the query on the same endpoint via this parameter.
          excludedQueryParams: ["saveAsKind"],
        },
        edge(
          "query_batch",
          "Run query batch",
          "Run APL and MPL queries in a single request",
          "/v1/query/batch",
          ["POST"],
        ),
      ],
    },
    {
      category: "write",
      tools: [
        edge(
          "ingest_events",
          "Ingest events",
          "Send events to a dataset",
          "/v1/ingest/*/",
          ["POST"],
        ),
        core(
          "create_dataset",
          "Create dataset",
          "Create a dataset",
          "/v2/datasets",
          ["POST"],
        ),
        core(
          "update_dataset",
          "Update dataset",
          "Change a dataset's description or retention settings",
          "/v2/datasets/*/",
          ["PUT"],
        ),
        core(
          "delete_dataset",
          "Delete dataset",
          "Delete a dataset and its data",
          "/v2/datasets/*/",
          ["DELETE"],
        ),
      ],
    },
  ],
};
