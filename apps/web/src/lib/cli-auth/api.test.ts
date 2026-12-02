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

const { confirmCliSession, confirmIdentity, ReauthenticationRequiredError } =
  await import("./api");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { confirmProblem } = await import("@/lib/screens/keys/key-words");

beforeEach(() => {
  apiFetch.mockReset();
});

describe("confirmCliSession refusals", () => {
  it.each([
    ["null", "Failed to confirm"],
    ['{"error":{"message":{"toString":null}}}', "Failed to confirm"],
    ['{"error":{"message":"Code expired","type":"gone"}}', "Code expired"],
    ['{"error":"Workspace required"}', "Workspace required"],
    ["<html>bad gateway</html>", "Failed to confirm"],
  ])("renders a sentence for the body %s", async (body, message) => {
    apiFetch.mockResolvedValue(new Response(body, { status: 410 }));
    const error = await confirmCliSession("ABCD-1234", "ws_1").catch(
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

  it("marks a refusal that needs 'confirm it's you'", async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message: "Confirm it's you, then try again.",
            code: "reauthentication_required",
          },
        }),
        { status: 403 },
      ),
    );
    const error = await confirmCliSession("ABCD-1234", "org_1").catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ReauthenticationRequiredError);
    apiFetch.mockResolvedValue(
      new Response('{"error":{"message":"No"}}', { status: 403 }),
    );
    const other = await confirmCliSession("ABCD-1234", "org_1").catch(
      (e: unknown) => e,
    );
    expect(other).not.toBeInstanceOf(ReauthenticationRequiredError);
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

describe("confirmIdentity", () => {
  /** The body `POST /v2/session/confirmation` sends with a refusal. */
  const refused = (code: string, issue: string) =>
    new Response(
      JSON.stringify({
        error: {
          code,
          message: "Refused.",
          details: [{ field: "", issue, message: "Refused." }],
          requestId: "req_1",
        },
      }),
      { status: 403 },
    );

  it("sends the password for the chosen organization", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await confirmIdentity("org_1", "hunter2");
    expect(apiFetch).toHaveBeenCalledWith(
      "/v2/session/confirmation",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ password: "hunter2" }),
        headers: { "X-Organization-Id": "org_1" },
      }),
    );
  });

  it("reads a sign-in with no password here as: sign in again", async () => {
    apiFetch.mockResolvedValue(
      refused("forbidden", "reauthentication_required"),
    );
    const error = await confirmIdentity("org_1", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(confirmProblem(error)).toEqual({ kind: "sign-in-again" });
  });

  it("reads a wrong password as a retry", async () => {
    apiFetch.mockResolvedValue(refused("forbidden", "wrong_password"));
    const error = await confirmIdentity("org_1", "x").catch((e: unknown) => e);
    expect(confirmProblem(error)).toEqual({
      kind: "retry",
      message: "That password is not right.",
    });
  });
});

describe("an empty organization id", () => {
  it.each([
    ["confirmCliSession", () => confirmCliSession("ABCD-1234", "")],
    ["confirmIdentity", () => confirmIdentity(" ", "hunter2")],
  ])("%s refuses it before any call", async (_name, call) => {
    await expect(call()).rejects.toThrow(
      "Pick an organization, then try again.",
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
