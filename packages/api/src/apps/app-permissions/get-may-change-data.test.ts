import { describe, expect, it } from "vitest";
import { getMayChangeData } from "./get-may-change-data";

describe("getMayChangeData", () => {
  it.each([
    ["AWS, a host of its known actions", "s3.eu-west-1.amazonaws.com"],
    ["AWS, a host beside them", "sqs.eu-west-1.amazonaws.com"],
    ["AWS, its second zone", "lambda.eu-west-1.api.aws"],
    ["Salesforce, an organization's own host", "acme.my.salesforce.com"],
    ["Vertex AI, a region's host", "us-central1-aiplatform.googleapis.com"],
    ["a host written in capitals", "S3.EU-WEST-1.AMAZONAWS.COM"],
  ])("yes on %s", (_what, host) => {
    expect(getMayChangeData(host)).toBe(true);
  });

  it.each([
    ["an app where a GET only reads", "api.attio.com"],
    ["a host no app has", "api.nobody.example.org"],
    ["the bare zone a pattern's star does not cover", "amazonaws.com"],
    ["a host that only ends like one", "amazonaws.com.example.org"],
    ["another Google API", "gmail.googleapis.com"],
  ])("no on %s", (_what, host) => {
    expect(getMayChangeData(host)).toBe(false);
  });
});
