import { describe, expect, it } from "vitest";
import { agentNameFromHost } from "./agent-credential-service";

describe("agentNameFromHost", () => {
  it("drops a local-network suffix on every system", () => {
    expect(agentNameFromHost("build-box.lan", "linux")).toBe("build-box");
    expect(agentNameFromHost("ci.internal", "docker")).toBe("ci");
  });

  it("reads a Mac's dashes as the spaces of its computer name", () => {
    expect(agentNameFromHost("Janes-MacBook-Pro.local", "macos")).toBe(
      "Janes MacBook Pro",
    );
  });

  it("keeps the dashes of any other host: they are part of its name", () => {
    expect(agentNameFromHost("ip-10-0-0-12", "linux")).toBe("ip-10-0-0-12");
    expect(agentNameFromHost("build_box", "docker")).toBe("build_box");
    expect(agentNameFromHost("DESKTOP-4F2K9", "windows")).toBe("DESKTOP-4F2K9");
  });

  it("keeps a host that is only a suffix, rather than answering nothing", () => {
    expect(agentNameFromHost(".local", "macos")).toBe(".local");
  });
});
