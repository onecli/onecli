// Which AWS services an IAM user's own policies allow, asked of AWS.
//
// IAM keeps a report for every user: the services its policies allow, and
// when each was last used. Only the list of services is read here, so the
// dashboard can hide the tools a key cannot use.
//
// Two calls to IAM, both signed with the key itself (Signature Version 4):
// the secret signs the request and is never sent.
//
// 1. `GenerateServiceLastAccessedDetails` starts the report for the user and
//    answers a job id.
// 2. `GetServiceLastAccessedDetails` reads the job. It is asked again while
//    the job is in progress, and page by page when the report is long.
//
// The key needs `iam:GenerateServiceLastAccessedDetails` and
// `iam:GetServiceLastAccessedDetails` on its own user for it. Many keys do
// not have them: then the answer is null, and nothing is concluded about
// what the key may do.
//
// The report reads only the user's own permission policies: the ones
// attached to the user and to its groups. It does not read resource
// policies, permission boundaries or organization policies. So a service on
// the list may still be refused, and a service off the list may still be
// reached through a resource's own policy.
//
// Nothing here logs or returns the secret, and no error carries it.
//
// `node:crypto` is not loaded here: the signing in `aws-identity` loads it
// where it is used. The apps registry is reachable from client code.

import { askAws, awsEndpoints, xmlField } from "./aws-identity";

/** How long the whole question may take, every call and wait included. */
const BUDGET_MS = 6000;

/** The most times the job is read: its waits and its pages together. */
const MAX_POLLS = 20;

/** The wait before a job in progress is read again. */
const POLL_WAIT_MS = 250;

/** The most services asked for in one page. */
const PAGE_SIZE = 1000;

/** A service's namespace, as IAM writes it: `s3`, `execute-api`. */
const NAMESPACE = /^[a-z0-9-]{1,64}$/;

const IAM_VERSION = "2010-05-08";

export interface AwsAccessTiming {
  /** Waits between two reads of a job in progress. A test does not sleep. */
  wait?: (ms: number) => Promise<void>;
  /** The clock the time budget is counted on, in milliseconds. */
  now?: () => number;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const report = async (
  key: { accessKeyId: string; secretAccessKey: string },
  region: string,
  userArn: string,
  timing: AwsAccessTiming,
): Promise<string[] | null> => {
  const now = timing.now ?? Date.now;
  const wait = timing.wait ?? sleep;
  const deadline = now() + BUDGET_MS;
  const { iam } = awsEndpoints(region);

  /** One answer's XML. Null: out of time, no answer, or a refusal. */
  const call = async (body: string): Promise<string | null> => {
    const left = deadline - now();
    if (left <= 0) return null;
    const res = await askAws(key, iam, "iam", body, left);
    if (!res?.ok) return null;
    return res.text();
  };

  const started = await call(
    `Action=GenerateServiceLastAccessedDetails&Version=${IAM_VERSION}&Arn=${encodeURIComponent(userArn)}`,
  );
  if (started === null) return null;
  const jobId = xmlField(started, "JobId");
  if (jobId === null || jobId === "") return null;

  const found = new Set<string>();
  let marker: string | null = null;
  for (let poll = 0; poll < MAX_POLLS; poll++) {
    const page = await call(
      `Action=GetServiceLastAccessedDetails&Version=${IAM_VERSION}&JobId=${encodeURIComponent(jobId)}&MaxItems=${PAGE_SIZE}` +
        (marker === null ? "" : `&Marker=${encodeURIComponent(marker)}`),
    );
    if (page === null) return null;
    const status = xmlField(page, "JobStatus");
    if (status === "IN_PROGRESS") {
      // A wait that ends past the budget only delays the same null.
      if (deadline - now() <= POLL_WAIT_MS) return null;
      await wait(POLL_WAIT_MS);
      continue;
    }
    // FAILED, a status not known here, or no status at all.
    if (status !== "COMPLETED") return null;
    for (const match of page.matchAll(
      /<ServiceNamespace>([^<]*)<\/ServiceNamespace>/g,
    )) {
      const namespace = match[1] ?? "";
      if (NAMESPACE.test(namespace)) found.add(namespace);
    }
    const truncated = xmlField(page, "IsTruncated");
    if (truncated === "false") return [...found].sort();
    if (truncated !== "true") return null;
    marker = xmlField(page, "Marker");
    if (marker === null || marker === "") return null;
  }
  return null;
};

/**
 * Asks AWS which services the policies of the IAM user `userArn` allow.
 * `region` is the key's default one, and says only which partition to ask.
 *
 * The services' namespaces, each once and sorted. An empty list is an
 * answer: the user's policies allow no service. Null is no answer: AWS
 * could not be asked, the key may not read the report, the report failed,
 * or it did not come in time. Bounded, and it never throws.
 */
export const allowedAwsServices = async (
  key: { accessKeyId: string; secretAccessKey: string },
  region: string,
  userArn: string,
  timing: AwsAccessTiming = {},
): Promise<string[] | null> => {
  try {
    return await report(key, region, userArn, timing);
  } catch {
    // Whatever was thrown is dropped whole: it is never logged or returned.
    return null;
  }
};
