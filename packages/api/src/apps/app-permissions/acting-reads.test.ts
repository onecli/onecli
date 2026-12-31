import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readThatActs } from "./acting-reads";
import { getAppPermissionDefinitions } from "./index";

/**
 * An app marked `getCanWrite` has a GET that runs code or changes data. Two
 * places must know each of them by name, and each has its own copy of the
 * rule: the gateway, which gives the answer of an approved read again and
 * lets a command approved on a read only read
 * (`apps/gateway/crates/policy-engine/src/acting_reads.rs`), and the MCP
 * `read` tool, which promises the chat app to only read (`acting-reads.ts`).
 *
 * So marking another app fails here until both say which of its GETs act,
 * and both answer the cases of `acting-reads-cases.json` alike.
 */

interface ReadCase {
  host: string;
  path: string;
  acts: boolean;
  why: string;
}

const cases: ReadCase[] = JSON.parse(
  readFileSync(new URL("./acting-reads-cases.json", import.meta.url), "utf8"),
);

const marked = getAppPermissionDefinitions()
  .filter((definition) => definition.getCanWrite)
  .map((definition) => definition.provider)
  .sort();

describe("apps where a GET can act", () => {
  it("are the ones this test names", () => {
    expect(marked).toEqual(["aws", "aws-role", "salesforce", "vertex-ai"]);
  });

  it("each have their rule in the gateway", () => {
    const rust = readFileSync(
      new URL(
        "../../../../../apps/gateway/crates/policy-engine/src/acting_reads.rs",
        import.meta.url,
      ),
      "utf8",
    );
    // The providers the gateway's match names, as its arms spell them.
    const body = /match provider \{([\s\S]*?)\n {4}\}/.exec(rust)?.[1] ?? "";
    const named = [...body.matchAll(/"([a-z0-9-]+)"(?=[^\n]*=>)/g)]
      .map((found) => found[1])
      .sort();
    expect(named).toEqual(marked);
  });

  // An app with no rule here acts on every GET, so a plain one that reads
  // shows the rule is there.
  it.each([
    "s3.us-east-1.amazonaws.com",
    "acme.my.salesforce.com",
    "us-central1-aiplatform.googleapis.com",
  ])("each have their rule here (%s)", (host) => {
    expect(readThatActs(host, "/")).toBe(false);
  });
});

describe("readThatActs", () => {
  it("has shared cases of both kinds", () => {
    expect(cases.filter((one) => one.acts).length).toBeGreaterThan(10);
    expect(cases.filter((one) => !one.acts).length).toBeGreaterThan(10);
  });

  it.each(cases)("$why ($host$path)", ({ host, path, acts }) => {
    expect(readThatActs(host, path)).toBe(acts);
  });

  // Spellings a service may still take for the same call. Nobody is asked
  // about a GET the MCP tool sends, so here they count as the call.
  it.each([
    [
      "Apex with an extension",
      "acme.my.salesforce.com",
      "/services/data/v66.0/tooling/executeAnonymous.json?anonymousBody=x",
    ],
    [
      "Apex with a path parameter",
      "acme.my.salesforce.com",
      "/services/data/v66.0/tooling/executeAnonymous;v=1?anonymousBody=x",
    ],
    [
      "Apex behind an escaped slash",
      "acme.my.salesforce.com",
      "/services/data/v66.0/tooling%2FexecuteAnonymous?anonymousBody=x",
    ],
    [
      "Apex with an escape in an escape",
      "acme.my.salesforce.com",
      "/services/data/v66.0/tooling/execute%2541nonymous?anonymousBody=x",
    ],
    [
      "an AWS Action with a space beside its name",
      "iam.amazonaws.com",
      "/?+Action=DeleteUser&UserName=a",
    ],
    [
      "an S3 Object Lambda alias with an escaped slash after it",
      "s3.us-east-1.amazonaws.com",
      "/reports-a1b2c3--ol-s3%2Fq4.csv",
    ],
    [
      "a Vertex AI method with a slash after it",
      "us-central1-aiplatform.googleapis.com",
      "/v1/projects/p/locations/l/datasets/d/datasetVersions/7:restore/",
    ],
  ])("takes %s for the call", (_what, host, path) => {
    expect(readThatActs(host, path)).toBe(true);
  });

  it.each([
    ["the bare zone a pattern's star does not cover", "amazonaws.com"],
    ["a host that only ends like one", "amazonaws.com.example.org"],
    ["another Google API", "gmail.googleapis.com"],
  ])("reads on a host of no marked app: %s", (_what, host) => {
    expect(readThatActs(host, "/a:b?Action=x")).toBe(false);
  });
});
