import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `refusal` is where a failed response becomes an `ApiError`, and callers
 * branch on its `status`. The behavior worth pinning: a body that parses as
 * JSON but isn't the `{ error }` envelope, or whose message isn't a string,
 * still yields an `ApiError` with the response's status instead of throwing
 * while the message is read.
 */

const apiFetch =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: (path: string, init?: RequestInit) => apiFetch(path, init),
}));

const {
  ApiError,
  apiDelete,
  apiGet,
  apiPost,
  refusal,
  refusalMessage,
  vaultScope,
} = await import("./client");

beforeEach(() => {
  apiFetch.mockReset();
});

describe("refusalMessage", () => {
  it.each([
    [
      "a nested envelope",
      { error: { message: "Try again later", type: "busy" } },
      "Try again later",
    ],
    [
      "a bare string",
      { error: "Already on this plan" },
      "Already on this plan",
    ],
    ["an empty string", { error: "" }, ""],
    ["null", null, null],
    ["an array", [], null],
    ["a number", 42, null],
    ["no error key", { message: "stray" }, null],
    ["a null error", { error: null }, null],
    ["a numeric message", { error: { message: 42 } }, null],
    ["an object message", { error: { message: { a: 1 } } }, null],
    [
      "an uncallable toString",
      { error: { message: { toString: null } } },
      null,
    ],
  ])("reads %s", (_label, body, expected) => {
    expect(refusalMessage(body)).toBe(expected);
  });
});

describe("refusal", () => {
  it.each([
    ["null", "Request failed: 409"],
    ['{"error":{"message":{"toString":null}}}', "Request failed: 409"],
    ['{"error":{"message":42}}', "Request failed: 409"],
    ['{"error":"Already on this plan"}', "Already on this plan"],
    [
      '{"error":{"message":"Try again later","type":"busy"}}',
      "Try again later",
    ],
    ['{"error":""}', ""],
  ])("keeps the status for the body %s", async (body, message) => {
    const error = refusal(new Response(body, { status: 409 }));
    await expect(error).resolves.toBeInstanceOf(ApiError);
    await expect(error).resolves.toMatchObject({ status: 409, message });
  });
});

describe("the JSON verbs", () => {
  it("reject with the response status when the error body is null", async () => {
    apiFetch.mockResolvedValue(new Response("null", { status: 409 }));
    const error = await apiPost("/v1/example", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409 });
  });

  it("apiGet reads the answer, passes its init on, and throws a refusal with its status", async () => {
    apiFetch.mockResolvedValueOnce(new Response('{"a":1}'));
    const init = { headers: { "X-Workspace-Id": "vault-1" } };
    await expect(apiGet("/v1/example", init)).resolves.toEqual({ a: 1 });
    expect(apiFetch).toHaveBeenCalledWith("/v1/example", init);

    apiFetch.mockResolvedValueOnce(
      new Response('{"error":"Not yours"}', { status: 403 }),
    );
    const error = await apiGet("/v1/example").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, message: "Not yours" });
  });

  it("apiDelete sends the method and nothing else, and reads no answer", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(apiDelete("/v1/example")).resolves.toBeUndefined();
    expect(apiFetch.mock.calls).toEqual([
      ["/v1/example", { method: "DELETE" }],
    ]);
  });

  it("apiPost sends the body as JSON, with the method and nothing else", async () => {
    apiFetch.mockResolvedValue(new Response('{"ok":true}'));
    await expect(apiPost("/v1/example", { plan: "team" })).resolves.toEqual({
      ok: true,
    });
    expect(apiFetch.mock.calls).toEqual([
      ["/v1/example", { method: "POST", body: '{"plan":"team"}' }],
    ]);
  });

  it("apiDelete throws a refusal with its status", async () => {
    apiFetch.mockResolvedValue(
      new Response('{"error":{"message":"Still in use"}}', { status: 409 }),
    );
    const error = await apiDelete("/v1/example").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, message: "Still in use" });
  });
});

describe("vaultScope", () => {
  it("names the vault in the header the API reads", () => {
    expect(vaultScope("vault-1")).toEqual({
      headers: { "X-Workspace-Id": "vault-1" },
    });
  });

  it.each([[undefined], [""]])(
    "sends no header for %j, so the call keeps the scope of its page",
    (vaultId) => {
      expect(vaultScope(vaultId)).toBeUndefined();
    },
  );
});
