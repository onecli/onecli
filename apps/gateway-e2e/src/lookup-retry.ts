import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * The one answer a proxy request may be sent again for.
 *
 * The gateway looks up the target's name before it sends anything, also
 * behind the recording forward proxy, so this suite depends on the machine's
 * resolver. When the resolver does not answer in time the gateway refuses the
 * request with `504 destination_lookup_timeout`. Nothing was sent, so sending
 * the request once more cannot repeat an operation and cannot hide a wrong
 * answer: every other status, and every other 504, is returned as it came.
 *
 * Each retry is printed and written to a log the run's global setup created,
 * and the count is printed when the run ends. A retry that goes unseen would
 * turn a slow resolver into a suite that is quietly slower.
 */
export const LOOKUP_TIMEOUT_CODE = "destination_lookup_timeout";

const errorCodeOf = (body: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("error" in parsed)) {
    return undefined;
  }
  return typeof parsed.error === "string" ? parsed.error : undefined;
};

/** Whether an answer is exactly the gateway's refused-lookup answer. */
export const isLookupTimeout = (status: number, body: string): boolean =>
  status === 504 && errorCodeOf(body) === LOOKUP_TIMEOUT_CODE;

/** Print one line for a retry and add it to the run's log. */
export const noteLookupRetry = (logPath: string, host: string): void => {
  console.warn(
    `[e2e] retry: the gateway answered ${LOOKUP_TIMEOUT_CODE} for ${host}, sending the request once more`,
  );
  appendFileSync(logPath, `${host}\n`);
};

/** The hosts retried in this run, one entry per retry. */
export const lookupRetries = (logPath: string): ReadonlyArray<string> =>
  existsSync(logPath)
    ? readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
