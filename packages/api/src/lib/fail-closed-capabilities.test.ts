import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OLD_CA } from "../testing/gateway-ca-fixture";

// Origin pinning and the CA source are security answers: with private code
// loaded and nothing installed (a start path that skipped the install), the
// stricter answer applies. With nothing private loaded, the public build's.
// Each case takes a fresh module graph, so its store starts empty.

vi.mock("../providers/self-url", () => ({
  getSelfUrl: () => "https://self.example",
}));

const SAVED = {
  GATEWAY_CA_PEM_FILE: process.env.GATEWAY_CA_PEM_FILE,
  GATEWAY_CA_CERT: process.env.GATEWAY_CA_CERT,
  HOME: process.env.HOME,
};

afterEach(() => {
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

const load = async (state: "public" | "private-uninstalled") => {
  vi.resetModules();
  const caps = await import("./build-capabilities");
  if (state === "private-uninstalled") caps.notePrivateBuild();
  return caps;
};

const forged = () =>
  new Request("http://internal.local/x", {
    headers: { "x-forwarded-host": "forged.example", host: "forged.example" },
  });

describe("origin pinning fails closed", () => {
  it("public build: the request's own origin", async () => {
    await load("public");
    const { getRequestOrigin } = await import("./request-origin");
    expect(getRequestOrigin(forged())).not.toBe("https://self.example");
  });

  it("private code, nothing installed: the pinned self origin", async () => {
    await load("private-uninstalled");
    const { getRequestOrigin, getApiCallbackOrigin } =
      await import("./request-origin");
    expect(getRequestOrigin(forged())).toBe("https://self.example");
    expect(getApiCallbackOrigin(forged())).toBe("https://self.example");
  });
});

describe("the CA source fails closed", () => {
  // A CA in the default home location, and no setting naming one.
  const withHomeCa = () => {
    const home = mkdtempSync(join(tmpdir(), "ca-home-"));
    const dir = join(home, ".onecli", "gateway");
    process.getBuiltinModule("node:fs").mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ca.pem"), OLD_CA);
    process.env.HOME = home;
    delete process.env.GATEWAY_CA_PEM_FILE;
    delete process.env.GATEWAY_CA_CERT;
    return () => rmSync(home, { recursive: true, force: true });
  };

  it("public build: reads the CA from the home directory", async () => {
    const done = withHomeCa();
    try {
      await load("public");
      const { loadPublishedCa } = await import("./gateway-ca");
      expect(loadPublishedCa()?.pem).toBe(OLD_CA);
    } finally {
      done();
    }
  });

  it("private code, nothing installed: never reads the home file", async () => {
    const done = withHomeCa();
    try {
      await load("private-uninstalled");
      const { loadPublishedCa } = await import("./gateway-ca");
      expect(loadPublishedCa()).toBeNull();
    } finally {
      done();
    }
  });
});
