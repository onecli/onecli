import { afterEach, describe, expect, it, vi } from "vitest";
import { agentGateway, agentProxyUrlFor } from "./agent-gateway";

// The one reader every agent answer goes through. These read the real
// process environment, as the answers do.
describe("agentGateway", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("plain by default: http and the address as set", () => {
    vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gateway:10255");
    vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "");
    vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "");
    expect(agentGateway()).toEqual({
      address: "gateway:10255",
      scheme: "http",
    });
  });

  // The hosted shape: the gateway refuses an agent session's token in plain, so
  // the answer must name the TLS listener.
  it("https when ONECLI_AGENT_PROXY_SCHEME says so", () => {
    vi.stubEnv("ONECLI_AGENT_PROXY_ADDRESS", "gateway.example.test:10255");
    vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "https");
    vi.stubEnv("ONECLI_AGENT_PROXY_TLS_ADDRESS", "gateway.example.test:443");
    expect(agentGateway()).toEqual({
      address: "gateway.example.test:443",
      scheme: "https",
    });
  });

  it("throws on a scheme it does not know, rather than hand out a wrong URL", () => {
    vi.stubEnv("ONECLI_AGENT_PROXY_SCHEME", "tls");
    expect(() => agentGateway()).toThrowError(/ONECLI_AGENT_PROXY_SCHEME/);
  });
});

describe("agentProxyUrlFor", () => {
  it("names the credential by its variable and keeps the scheme", () => {
    expect(
      agentProxyUrlFor({ address: "g.example:443", scheme: "https" }, "CRED"),
    ).toBe("https://x:$CRED@g.example:443");
  });
});
