import { describe, expect, it } from "vitest";
import { keeperPairFields } from "./gateway-sources";

describe("keeperPairFields", () => {
  it("sends a one-time access token as one", () => {
    expect(keeperPairFields("one_time_token", "  US:abcDEF123-_  ")).toEqual({
      one_time_token: "US:abcDEF123-_",
    });
  });

  it("sends a base64 configuration with its format", () => {
    expect(keeperPairFields("base64", "eyJob3N0bmFtZSI6In0=")).toEqual({
      ksm_config: "eyJob3N0bmFtZSI6In0=",
      ksm_config_format: "base64",
    });
  });

  it("sends a JSON configuration with its format", () => {
    const config = '{"hostname":"keepersecurity.com"}';
    expect(keeperPairFields("json", config)).toEqual({
      ksm_config: config,
      ksm_config_format: "json",
    });
  });

  it("follows the method picked, never the value's look", () => {
    expect(keeperPairFields("one_time_token", "{not json}")).toEqual({
      one_time_token: "{not json}",
    });
  });

  it("refuses only an empty value: the gateway judges the rest", () => {
    expect(keeperPairFields("json", "   ")).toBeNull();
  });
});
