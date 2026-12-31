import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `confirmCliSession` rides raw `apiFetch` (it needs a custom header) and
 * parses its own refusal, so it is the one door outside the JSON verbs where
 * a body that is not the `{ error }` envelope can reach a person. The confirm
 * screen renders `error.message` verbatim: it must be the server's words or
 * this file's own fallback, never a `TypeError` from reading the body.
 */

const apiFetch =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init),
}));

const { confirmCliSession } = await import("./api");

beforeEach(() => {
  apiFetch.mockReset();
});

describe("confirmCliSession refusals", () => {
  it.each([
    ["null", "Failed to confirm"],
    ['{"error":{"message":{"toString":null}}}', "Failed to confirm"],
    ['{"error":{"message":"Code expired","type":"gone"}}', "Code expired"],
    ['{"error":"Vault required"}', "Vault required"],
    ["<html>bad gateway</html>", "Failed to confirm"],
  ])("renders a sentence for the body %s", async (body, message) => {
    apiFetch.mockResolvedValue(new Response(body, { status: 410 }));
    const error = await confirmCliSession("ABCD-1234", "org_1").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message });
  });

  it("sends the chosen organization as the tenancy header", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await confirmCliSession("ABCD-1234", "org_1");
    expect(apiFetch).toHaveBeenCalledWith(
      "/v1/auth/cli/confirm",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ code: "ABCD-1234" }),
        headers: { "X-Organization-Id": "org_1" },
      }),
    );
  });
});

describe("confirmCliSession answer", () => {
  it("names the first-run vault of a brand-new account", async () => {
    apiFetch.mockResolvedValue(
      new Response('{"status":"ok","firstRunVaultId":"v1"}', { status: 200 }),
    );
    expect(await confirmCliSession("ABCD-1234", "org_1")).toEqual({
      firstRunVaultId: "v1",
    });
  });

  it.each([
    ['{"status":"ok"}', "everyone else's answer"],
    ['{"status":"ok","firstRunVaultId":""}', "an empty id"],
    ['{"status":"ok","firstRunVaultId":7}', "an id that is not text"],
    ["<html>ok</html>", "a body that is not JSON"],
  ])(
    "names none for %s (%s): the terminal is connected all the same",
    async (body) => {
      apiFetch.mockResolvedValue(new Response(body, { status: 200 }));
      expect(await confirmCliSession("ABCD-1234", "org_1")).toEqual({
        firstRunVaultId: null,
      });
    },
  );
});

describe("an empty organization id", () => {
  it("confirmCliSession refuses it before any call", async () => {
    await expect(confirmCliSession("ABCD-1234", "")).rejects.toThrow(
      "Pick an organization, then try again.",
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
