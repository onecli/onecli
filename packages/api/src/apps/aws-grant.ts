// What an AWS key may do, as a connection keeps it.
//
// A key is not given permissions when it is connected: they are its IAM
// user's, set in AWS. When the key may read them (`aws-access`), the
// services it is allowed are kept in the connection's grant beside the
// entry every AWS connection holds, so the dashboard can list only the
// tools the key can use. When it may not, nothing is kept and nothing is
// concluded.
//
// CLIENT-SAFE: data only.

import type { OAuthPermission } from "./types";
import type { AnyOf, ToolScopes } from "./tool-scopes";

/** In a grant: AWS was asked what the key may do, and answered. Without it
 *  the services below say nothing, whether they are there or not. */
export const AWS_GRANT_CHECKED = "aws:checked";

/** A service in a grant, from its IAM namespace: `aws:s3`. */
const awsServiceScope = (namespace: string): string => `aws:${namespace}`;

/** The IAM namespaces of the services the app has tools for. */
const AWS_TOOL_SERVICES = [
  "s3",
  "lambda",
  "ec2",
  "logs",
  "iam",
  "dynamodb",
  "ses",
  "secretsmanager",
  "cloudformation",
] as const;

const NAMES: Record<(typeof AWS_TOOL_SERVICES)[number], [string, string]> = {
  s3: ["S3", "Buckets and objects"],
  lambda: ["Lambda", "Functions"],
  ec2: ["EC2", "Instances and networking"],
  logs: ["CloudWatch Logs", "Log groups and events"],
  iam: ["IAM", "Users, roles and policies"],
  dynamodb: ["DynamoDB", "Tables and items"],
  ses: ["SES", "Sending email"],
  secretsmanager: ["Secrets Manager", "Stored secrets"],
  cloudformation: ["CloudFormation", "Stacks"],
};

/**
 * The services a key can be allowed, named as AWS names them. One per
 * service, not per kind of request: IAM's report says which services a
 * user's policies allow, not which actions.
 */
export const AWS_SERVICE_PERMISSIONS: OAuthPermission[] = AWS_TOOL_SERVICES.map(
  (namespace) => ({
    scope: awsServiceScope(namespace),
    name: NAMES[namespace][0],
    description: NAMES[namespace][1],
    access: "write",
  }),
);

/** An AWS tool works when the key's policies allow its service. */
const service = (namespace: (typeof AWS_TOOL_SERVICES)[number]): AnyOf => [
  awsServiceScope(namespace),
];

/** By service, as IAM's report is. */
export const AWS_TOOL_SCOPES: ToolScopes = {
  tools: {
    s3_list_buckets: service("s3"),
    s3_read_objects: service("s3"),
    s3_upload: service("s3"),
    s3_delete: service("s3"),
    lambda_list_functions: service("lambda"),
    lambda_get_function: service("lambda"),
    lambda_invoke: service("lambda"),
    lambda_delete: service("lambda"),
    ec2_access: service("ec2"),
    cloudwatch_logs_access: service("logs"),
    iam_access: service("iam"),
    // Every key may ask STS who it is, whatever its policies say.
    sts_access: [AWS_GRANT_CHECKED],
    dynamodb_access: service("dynamodb"),
    ses_send: service("ses"),
    secrets_manager_access: service("secretsmanager"),
    cloudformation_access: service("cloudformation"),
  },
};

/** An IAM user's name, as AWS allows it. */
export const IAM_USER_NAME = /^[\w+=,.@-]{1,64}$/;

const IAM_CONSOLE = "https://console.aws.amazon.com/iam/home";

/** The key's IAM user in the console, on its permissions, or the list of
 *  users when the user is not known. */
export const awsPermissionsPage = (keyUser: string | null): string =>
  keyUser &&
  keyUser !== "root" &&
  IAM_USER_NAME.test(keyUser) &&
  // A name of dots alone is a step in an address, not a user.
  !/^\.+$/.test(keyUser)
    ? `${IAM_CONSOLE}#/users/details/${encodeURIComponent(keyUser)}?section=permissions`
    : `${IAM_CONSOLE}#/users`;

/**
 * What a grant keeps of IAM's answer: that it was asked, and the services
 * the app has tools for that it allows. `services` is null when AWS could
 * not be asked: then nothing is kept.
 */
export const awsGrantOf = (services: readonly string[] | null): string[] => {
  if (services === null) return [];
  const allowed = new Set(services);
  return [
    AWS_GRANT_CHECKED,
    ...AWS_TOOL_SERVICES.filter((namespace) => allowed.has(namespace)).map(
      awsServiceScope,
    ),
  ];
};
