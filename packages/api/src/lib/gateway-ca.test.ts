import { afterEach, describe, expect, it, vi } from "vitest";
import { BRIDGE, NEW_CA, OLD_CA } from "../testing/gateway-ca-fixture";

const { env, error } = vi.hoisted(() => ({
  env: { GATEWAY_CA_CERT: "", GATEWAY_CA_PEM_FILE: "", HOME: "/nowhere" },
  error: vi.fn(),
}));
vi.mock("./env", () => env);
vi.mock("./logger", () => ({ logger: { error } }));

import { loadPublishedCa } from "./gateway-ca";

afterEach(() => {
  env.GATEWAY_CA_CERT = "";
  error.mockClear();
});

const published = (list: string) => {
  env.GATEWAY_CA_CERT = list;
  return loadPublishedCa();
};

describe("the certificates agents are given", () => {
  it.each([
    ["before a change", OLD_CA, OLD_CA],
    ["published", OLD_CA + NEW_CA, OLD_CA + NEW_CA],
    ["switched", BRIDGE + NEW_CA + OLD_CA, NEW_CA + OLD_CA],
    ["the old one dropped", BRIDGE + NEW_CA, NEW_CA],
  ])("%s: every CA of the list and never the bridge", (_, list, given) => {
    expect(published(list)?.pem).toBe(given);
  });

  it("names a list by the same fingerprint the CLI computes", () => {
    // Pinned in both repos, on the same two certificates: onecli-cli's
    // internal/sessionapi/testdata/gateway-ca.pem.
    expect(published(OLD_CA + NEW_CA)?.fingerprint).toBe(
      "sha256:c4ed5b25715dac628697b95aaf0a489591fc201576d81effe504e4e7fa58b83e",
    );
    expect(published(NEW_CA + OLD_CA)?.fingerprint).not.toBe(
      published(OLD_CA + NEW_CA)?.fingerprint,
    );
  });

  it("reads past the text and line ends a hand-kept list has", () => {
    const kept = `# old\r\n${OLD_CA.replaceAll("\n", "\r\n")}\n# new\n${NEW_CA.trim()}`;
    expect(published(kept)).toEqual(published(OLD_CA + NEW_CA));
  });

  it("gives nothing when there is no list, or only a bridge", () => {
    expect(published("")).toBeNull();
    expect(published(BRIDGE)).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });

  it("gives nothing, and says so, when one certificate is broken", () => {
    expect(published(OLD_CA + NEW_CA.replace("MII", "AAA"))).toBeNull();
    expect(error).toHaveBeenCalledOnce();
  });
});
