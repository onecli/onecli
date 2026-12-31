import {
  KEY_ACCOUNT_METADATA_KEY,
  KEY_ID_METADATA_KEY,
  KEY_USER_METADATA_KEY,
  WHOLE_KEY_ID_METADATA_KEY,
} from "../lib/connection-display";
import { allowedAwsServices } from "./aws-access";
import {
  AWS_GRANT_CHECKED,
  AWS_SERVICE_PERMISSIONS,
  AWS_TOOL_SCOPES,
  awsGrantOf,
  awsPermissionsPage,
} from "./aws-grant";
import { identifyAwsKey } from "./aws-identity";
import { ConnectInputError } from "./connect-input-error";
import type { AppDefinition, OAuthExchangeResult } from "./types";

const AWS_ACCESS_KEY_PATTERN = /^[A-Z0-9]{16,128}$/;
const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z0-9]+){1,3}$/;

/**
 * The region a key is given when none is chosen. The gateway signs a request
 * for the region its host names (`s3.eu-west-2.amazonaws.com`), and falls
 * back to this one only for a host that names none (`sts.amazonaws.com`),
 * so most keys never need another.
 */
export const DEFAULT_AWS_REGION = "us-east-1";

/** In every AWS connection's grant, whatever else is known of its key. */
const AWS_GRANT = "AWS IAM Credentials";

/**
 * Asks AWS again what a stored key may do, for a connection whose key's
 * permissions changed in AWS since it was given. Null when AWS does not
 * say: it cannot be reached, the key is no longer good, or it may not read
 * its own permissions.
 */
const readGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  const { accessKeyId, secretAccessKey, region } = credentials;
  if (typeof accessKeyId !== "string" || typeof secretAccessKey !== "string")
    return null;
  const key = { accessKeyId, secretAccessKey };
  const where = typeof region === "string" ? region : DEFAULT_AWS_REGION;
  const who = await identifyAwsKey(key, where);
  if (who.status !== "known") return null;
  // A root key is allowed everything: nothing is missing, and nothing to ask.
  if (who.userName === "root") return [AWS_GRANT];
  if (!who.userArn) return null;
  const services = await allowedAwsServices(key, where, who.userArn);
  return services === null ? null : [AWS_GRANT, ...awsGrantOf(services)];
};

const exchangeCredentials = async (
  fields: Record<string, string>,
): Promise<OAuthExchangeResult> => {
  // Copied keys often come with a space or a line break, which AWS would
  // answer as a wrong key.
  const accessKeyId = fields.accessKeyId?.trim();
  const secretAccessKey = fields.secretAccessKey?.trim();
  const region = fields.region?.trim() || DEFAULT_AWS_REGION;

  if (!accessKeyId || !secretAccessKey) {
    throw new ConnectInputError(
      "Access Key ID and Secret Access Key are required",
    );
  }
  if (!AWS_ACCESS_KEY_PATTERN.test(accessKeyId)) {
    throw new ConnectInputError(
      "Invalid Access Key ID format. Expected uppercase alphanumeric (e.g., AKIAIOSFODNN7EXAMPLE)",
    );
  }
  if (!AWS_REGION_PATTERN.test(region)) {
    throw new ConnectInputError(
      "Invalid region format. Expected format like us-east-1, eu-west-2",
    );
  }

  const maskedKey = `${accessKeyId.slice(0, 4)}...${accessKeyId.slice(-4)}`;

  // AWS is asked who the key is: that proves it, and names it. A key AWS
  // refuses is not stored. An AWS that cannot be asked (no way out to it, an
  // outage) says nothing about the key, so it is stored under the app's
  // name, as it was before this check.
  const who = await identifyAwsKey({ accessKeyId, secretAccessKey }, region);
  if (who.status === "refused") {
    throw new Error(
      who.code === "SignatureDoesNotMatch"
        ? "AWS rejected this key: the Secret Access Key does not match the Access Key ID."
        : "AWS rejected this key. Check the Access Key ID, and that the key is active in AWS. For a GovCloud or China account, set its region under Advanced.",
    );
  }
  const known = who.status === "known" ? who : null;
  // What the key was called when it was made in AWS, else whose it is.
  const name =
    known?.description ?? (known?.userName ? `AWS · ${known.userName}` : "AWS");

  // Which services the key's user is allowed, so the dashboard lists only
  // the tools the key can use. Asked of an IAM user's key only: a root key
  // is allowed everything. A key that may not read its own permissions, and
  // an AWS that does not answer in time, keep nothing, and every tool is
  // listed as before.
  const services = known?.userArn
    ? await allowedAwsServices(
        { accessKeyId, secretAccessKey },
        region,
        known.userArn,
      )
    : null;

  return {
    credentials: {
      type: "aws_iam",
      accessKeyId,
      secretAccessKey,
      region,
    },
    scopes: [AWS_GRANT, ...awsGrantOf(services)],
    // Named as it is in AWS, unless the person names it here. The masked
    // key id is not its name: it tells two keys apart. The account and the
    // user say whose key it is. None of them is a secret.
    metadata: {
      name,
      region,
      [KEY_ID_METADATA_KEY]: maskedKey,
      // The whole access key id: it tells two keys apart for certain, and
      // the form starts from it on a reconnect (its `accessKeyId` field).
      // AWS treats it as a name, not a secret: the secret is the other half.
      [WHOLE_KEY_ID_METADATA_KEY]: accessKeyId,
      ...(known ? { [KEY_ACCOUNT_METADATA_KEY]: known.accountId } : {}),
      ...(known?.userName ? { [KEY_USER_METADATA_KEY]: known.userName } : {}),
    },
  };
};

export const aws: AppDefinition = {
  id: "aws",
  setupGuideUrl: "https://onecli.sh/docs/integrations/aws",
  name: "AWS",
  apiDocsUrl: "https://docs.aws.amazon.com/general/latest/gr/",
  icon: "/icons/aws.svg",
  darkIcon: "/icons/aws-light.svg",
  description: "Access AWS services: S3, EC2, Lambda, and more.",
  connectionMethod: {
    type: "credentials_import",
    fields: [
      {
        name: "accessKeyId",
        label: "Access Key ID",
        placeholder: "AKIAIOSFODNN7EXAMPLE",
        prefill: true,
      },
      {
        name: "secretAccessKey",
        label: "Secret Access Key",
        placeholder: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        secret: true,
      },
      {
        // Under Advanced, already filled: few requests need it.
        name: "region",
        label: "Default Region",
        description:
          "Used for requests whose address names no region. Most name their own.",
        placeholder: DEFAULT_AWS_REGION,
        optional: true,
        defaultValue: DEFAULT_AWS_REGION,
        prefill: true,
      },
    ],
    exchangeCredentials,
    grant: {
      permissions: AWS_SERVICE_PERMISSIONS,
      checked: AWS_GRANT_CHECKED,
      read: readGrant,
      toolScopes: AWS_TOOL_SCOPES,
      page: awsPermissionsPage,
    },
    fileImport: {
      label: "Import from credentials file",
      accept: ".json,application/json",
      keyMap: {
        aws_access_key_id: "accessKeyId",
        aws_secret_access_key: "secretAccessKey",
        region: "region",
      },
    },
  },
  labelHint: 'e.g. "production", "dev-account"',
};
