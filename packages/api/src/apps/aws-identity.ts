// Who an AWS access key is, asked of AWS while it is being connected.
//
// Two calls, both signed with the key itself (Signature Version 4): the
// secret signs the request and is never sent.
//
// 1. STS `GetCallerIdentity` proves the key and names its account and IAM
//    user. Every valid key may call it: it needs no permission, and no
//    policy can deny it.
// 2. IAM `ListUserTags` reads the description the key was given when it was
//    created. The console keeps that as a tag on the key's IAM user, under
//    the access key id. The key needs `iam:ListUserTags` on its own user
//    for it, and many keys do not have it: then there is no description.
//
// Nothing here logs or returns the secret, and no error carries it.
//
// `node:crypto` is loaded where it is used, never at the top: the apps
// registry is reachable from client code (see `ConnectionMethod`).

import { cleanLabel } from "../lib/clean-label";
import { IAM_USER_NAME } from "./aws-grant";

export interface AwsSigningInput {
  method: "GET" | "POST";
  host: string;
  /** The body, as it is sent. Empty for a GET. */
  body: string;
  /** Sent and signed as `content-type` when given. */
  contentType?: string;
  /** The region and service the signature is scoped to. */
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}

/**
 * The headers of a Signature Version 4 request to `/` with no query: the
 * ones it signs (`host`, `x-amz-date`, `content-type`) and `authorization`.
 * `host` is returned for the signature's sake: `fetch` sets it from the URL.
 */
export const signAwsRequest = async (
  input: AwsSigningInput,
): Promise<Record<string, string>> => {
  const { createHash, createHmac } = await import("node:crypto");
  const sha256Hex = (data: string): string =>
    createHash("sha256").update(data, "utf8").digest("hex");
  const hmac = (key: Buffer | string, data: string): Buffer =>
    createHmac("sha256", key).update(data, "utf8").digest();
  // 20150830T123600Z, and its day 20150830.
  const amzDate = input.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const signed: Record<string, string> = {
    ...(input.contentType === undefined
      ? {}
      : { "content-type": input.contentType }),
    host: input.host,
    "x-amz-date": amzDate,
  };
  const names = Object.keys(signed).sort();
  const canonicalRequest = [
    input.method,
    "/",
    "",
    ...names.map((name) => `${name}:${signed[name]?.trim() ?? ""}`),
    "",
    names.join(";"),
    sha256Hex(input.body),
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const dayKey = hmac(`AWS4${input.secretAccessKey}`, day);
  const serviceKey = hmac(hmac(dayKey, input.region), input.service);
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = hmac(signingKey, stringToSign).toString("hex");
  return {
    ...signed,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
};

interface AwsEndpoint {
  host: string;
  /** The region its signatures are scoped to. */
  region: string;
}

/**
 * Where STS and IAM answer for a region's partition: in the one region where
 * both are always on. A key is good or not for the whole account, and STS in
 * a region the account has not enabled refuses a good key with the same code
 * as a bad one, so the key's own default region is never the one asked.
 */
export const awsEndpoints = (
  region: string,
): { sts: AwsEndpoint; iam: AwsEndpoint } => {
  if (region.startsWith("cn-"))
    return {
      sts: { host: "sts.cn-north-1.amazonaws.com.cn", region: "cn-north-1" },
      iam: { host: "iam.cn-north-1.amazonaws.com.cn", region: "cn-north-1" },
    };
  if (region.startsWith("us-gov-"))
    return {
      sts: {
        host: "sts.us-gov-west-1.amazonaws.com",
        region: "us-gov-west-1",
      },
      iam: { host: "iam.us-gov.amazonaws.com", region: "us-gov-west-1" },
    };
  return {
    sts: { host: "sts.us-east-1.amazonaws.com", region: "us-east-1" },
    iam: { host: "iam.amazonaws.com", region: "us-east-1" },
  };
};

/** The codes STS answers when the key itself is the problem: an id it does
 *  not know, a secret that does not match, a key that is off. Any other
 *  failure (throttling, an outage) says nothing about the key. */
const KEY_REFUSED = new Set([
  "InvalidClientTokenId",
  "SignatureDoesNotMatch",
  "UnrecognizedClientException",
]);

/** STS answers `SignatureDoesNotMatch` for our clock too, when it is more
 *  than 15 minutes off. Only the message tells it from a wrong secret. */
const CLOCK_IS_OFF = /^Signature (expired|not yet current)/;

/** Why AWS refused the key, or null when its answer is not about the key. */
const refusalCode = (xml: string): string | null => {
  const code = xmlField(xml, "Code");
  if (code === null || !KEY_REFUSED.has(code)) return null;
  return CLOCK_IS_OFF.test(xmlField(xml, "Message") ?? "") ? null : code;
};

export type AwsKeyIdentity =
  /** AWS says the key is not good. `code` is AWS's own word for why. */
  | { status: "refused"; code: string }
  /** AWS could not be asked, or its answer was not understood. */
  | { status: "unknown" }
  | {
      status: "known";
      accountId: string;
      /** The IAM user's name, `root` for an account's root key. Null for
       *  any other kind of caller. */
      userName: string | null;
      /** The caller's ARN when it is an IAM user. Null for the root and
       *  any other kind of caller. */
      userArn: string | null;
      /** What the key was called when it was created. Null: none was
       *  given, or the key may not read its user's tags. */
      description: string | null;
    };

const TIMEOUT_MS = 5000;

/** The longest description kept as a name. */
const DESCRIPTION_MAX = 100;

const xmlText = (value: string): string =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** The text of the first `<tag>` in an XML answer, or null. */
export const xmlField = (xml: string, tag: string): string | null => {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match?.[1] === undefined ? null : xmlText(match[1]);
};

/** An IAM user's ARN, in any partition, with or without a path. */
const IAM_USER_ARN =
  /^arn:aws(-cn|-us-gov)?:iam::\d{12}:user\/[\w+=,.@/-]{1,576}$/;

/** The user's name in an IAM user's ARN (`…:user/path/dana`), `root` for
 *  the account's own (`…:root`), and null for any other caller. */
export const iamUserOf = (arn: string): string | null => {
  const resource = arn.split(":").slice(5).join(":");
  if (resource === "root") return "root";
  if (!resource.startsWith("user/")) return null;
  const name = resource.split("/").pop() ?? "";
  return IAM_USER_NAME.test(name) ? name : null;
};

/** The description tag of `accessKeyId` in a `ListUserTags` answer, as one
 *  line a person can read as a name: it is whatever someone typed into AWS. */
export const keyDescriptionIn = (
  xml: string,
  accessKeyId: string,
): string | null => {
  const wanted = accessKeyId.toLowerCase();
  for (const member of xml.matchAll(/<member>([\s\S]*?)<\/member>/g)) {
    const body = member[1] ?? "";
    if (xmlField(body, "Key")?.toLowerCase() !== wanted) continue;
    return cleanLabel(xmlField(body, "Value") ?? "", DESCRIPTION_MAX);
  }
  return null;
};

interface AwsKey {
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * One signed form POST to an AWS query API. Null: no answer in time.
 * `timeoutMs` is how long this one call may take: a caller with a budget
 * for several calls gives what is left of it.
 */
export const askAws = async (
  key: AwsKey,
  endpoint: AwsEndpoint,
  service: string,
  body: string,
  timeoutMs: number = TIMEOUT_MS,
): Promise<Response | null> => {
  const signed = await signAwsRequest({
    method: "POST",
    host: endpoint.host,
    body,
    contentType: "application/x-www-form-urlencoded",
    region: endpoint.region,
    service,
    ...key,
    now: new Date(),
  });
  // `fetch` sets `host` itself, from the URL.
  const headers = Object.fromEntries(
    Object.entries(signed).filter(([name]) => name !== "host"),
  );
  return fetch(`https://${endpoint.host}/`, {
    method: "POST",
    headers,
    body,
    // AWS answers these in place. A redirect is no answer, and is never
    // followed with a signed request.
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => null);
};

/**
 * Asks AWS who a key is. `region` is the key's default one, and says only
 * which partition to ask. Bounded: the connect request awaits it. It never
 * throws: a key AWS refuses, and an AWS that cannot be asked, are answers.
 */
export const identifyAwsKey = async (
  key: AwsKey,
  region: string,
): Promise<AwsKeyIdentity> => {
  const { sts, iam } = awsEndpoints(region);
  const res = await askAws(
    key,
    sts,
    "sts",
    "Action=GetCallerIdentity&Version=2011-06-15",
  );
  if (!res) return { status: "unknown" };
  const xml = await res.text().catch(() => "");
  if (!res.ok) {
    const code = refusalCode(xml);
    return code === null ? { status: "unknown" } : { status: "refused", code };
  }
  const accountId = xmlField(xml, "Account");
  const arn = xmlField(xml, "Arn");
  if (accountId === null || !/^\d{12}$/.test(accountId) || arn === null)
    return { status: "unknown" };
  const userName = iamUserOf(arn);

  // Only an IAM user's key has a description, kept on that user.
  let description: string | null = null;
  if (userName !== null && userName !== "root") {
    const tags = await askAws(
      key,
      iam,
      "iam",
      `Action=ListUserTags&Version=2010-05-08&UserName=${encodeURIComponent(userName)}`,
    );
    if (tags?.ok)
      description = keyDescriptionIn(
        await tags.text().catch(() => ""),
        key.accessKeyId,
      );
  }
  return {
    status: "known",
    accountId,
    userName,
    userArn: IAM_USER_ARN.test(arn) ? arn : null,
    description,
  };
};
