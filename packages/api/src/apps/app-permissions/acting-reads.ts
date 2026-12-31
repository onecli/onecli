import { asciiLower, hostMatches, readLeniently } from "../../lib/path-match";
import { getAppPermissionDefinitions } from "./index";

/** A GET as the rules below read it. */
interface Read {
  /** In lower case, with no dot at its end. */
  host: string;
  /** In lower case, with no query. Only an escaped slash is still escaped. */
  path: string;
  query: string;
}

/**
 * The service an AWS host belongs to: the label right before its region, also
 * through a VPC endpoint, on its FIPS name and on the dual-stack ending. Any
 * other label a customer names: a bucket can be called `execute-api` too.
 */
const AWS_SERVICE =
  /(?:^|\.)([^.]+?)(?:-fips)?\.[a-z]+(?:-[a-z]+)*-[0-9]+\.(?:(?:vpce\.)?amazonaws\.com|api\.aws)$/;

/**
 * Whether an S3 address names an Object Lambda access point by its alias, in
 * a bucket's place. S3 keeps the ending `--ol-s3` for them, so no bucket has
 * it, but an object can.
 *
 * The bucket is what stands before S3's own label in the host (`s3`,
 * `s3-fips`, `s3-us-west-2`), and with nothing there it is first in the path.
 * A VPC endpoint puts `bucket.vpce-{id}` between the two.
 */
const namesAnObjectLambda = ({ host, path }: Read): boolean => {
  const s3 = /^(?:(.*)\.)?s3(?:-[^.]+)?\./.exec(host);
  if (!s3) return false;
  const bucket = (s3[1] ?? "").replace(/(?:^|\.)bucket\.vpce-[^.]+$/, "");
  return bucket
    ? /^[^.]+--ol-s3$/.test(bucket)
    : /^\/+[^/]+--ol-s3(?:\/|%2f|$)/.test(path);
};

/** AWS IoT's ConfirmTopicRuleDestination, a GET that turns a destination on. */
const CONFIRMS_A_DESTINATION = /^\/+confirmdestination(?:\/|%2f)/;

const awsActs = (read: Read): boolean => {
  const service = AWS_SERVICE.exec(read.host)?.[1];
  return (
    // Code a customer put behind the host.
    service === "execute-api" ||
    service === "s3-object-lambda" ||
    namesAnObjectLambda(read) ||
    (service === "iot" && CONFIRMS_A_DESTINATION.test(read.path)) ||
    // The AWS Query API runs any `Action`, deletes included, as a GET.
    [...new URLSearchParams(read.query).keys()].some(
      (name) => asciiLower(name.trim()) === "action",
    )
  );
};

/**
 * What runs Apex on Salesforce: the query string, the organization's own
 * REST classes, and its tests (`runTestsAsynchronous` and
 * `runTestsSynchronous`, which take a GET up to API version 36). A whole
 * name, with whatever may follow one (`executeAnonymous.json`): an object of
 * the organization's own can be called `RunTests__c`.
 */
const RUNS_APEX =
  /(?:\/|%2f)(?:executeanonymous|apexrest|runtestsa?synchronous)(?![a-z0-9_-])/;

/** Which GETs act, for each app the catalog marks `getCanWrite`. */
const ACTS: Partial<Record<string, (read: Read) => boolean>> = {
  aws: awsActs,
  "aws-role": awsActs,
  salesforce: ({ path }) => RUNS_APEX.test(path),
  // A custom method (`datasetVersions/7:restore`).
  "vertex-ai": ({ path }) =>
    path.split("/").filter(Boolean).at(-1)?.includes(":") ?? false,
};

/**
 * Whether a GET (or a HEAD) of `path` on `host` may run code or change data.
 * `path` may carry a query string.
 *
 * On most services a GET only reads. On the few apps the catalog marks
 * `getCanWrite` some GETs act, and a caller that promises to only read must
 * not send those. The MCP `read` tool makes that promise to the chat app,
 * which may then run it without asking the person.
 *
 * It is the gateway's `read_that_acts`
 * (`apps/gateway/crates/policy-engine/src/acting_reads.rs`), and both are
 * tested on `acting-reads-cases.json`. This one also takes looser spellings
 * of a name, since nobody is asked about a GET it misses. A marked app with
 * no rule here acts on every GET.
 *
 * The host alone names the app, whichever service the call uses: a key a
 * person typed for such a host reaches the same API as the app's own
 * credential.
 */
export const readThatActs = (host: string, path: string): boolean => {
  const at = path.indexOf("?");
  const read: Read = {
    host: asciiLower(host).replace(/\.$/, ""),
    path: readLeniently(at === -1 ? path : path.slice(0, at)),
    query: at === -1 ? "" : path.slice(at + 1),
  };
  return getAppPermissionDefinitions().some(
    ({ provider, getCanWrite }) =>
      getCanWrite?.hosts.some((pattern) => hostMatches(read.host, pattern)) &&
      (ACTS[provider]?.(read) ?? true),
  );
};
