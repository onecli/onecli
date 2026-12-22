import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimSignupBodySchema,
  lookUpSignupBodySchema,
  verifySignupBodySchema,
} from "@onecli/api/lib/openapi/signups";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { claim, isBoundElsewhere, lookUp, verify } =
  await import("./v2-signups");
const { V2ApiError } = await import("./v2-client");

const TOKEN = `oc_claim_${"a".repeat(43)}`;
const CODE = "KTRM-DQWX";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path,
    method: init?.method ?? "",
    headers: new Headers(init?.headers),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
};

/** A secret is in the body only: never in an address, a query or a header. */
const onlyInBody = (secret: string) => {
  expect(call().path).not.toContain(secret);
  expect([...call().headers.values()].join(" ")).not.toContain(secret);
};

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 signups client, the person's side", () => {
  it("looks a claim link up with its token in the body alone", async () => {
    apiFetch.mockResolvedValue(json({ id: "su1", status: "unclaimed" }));
    await expect(lookUp(TOKEN)).resolves.toEqual({
      id: "su1",
      status: "unclaimed",
    });
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/signups/lookup");
    expect(call().body).toEqual({ claimToken: TOKEN });
    expect(lookUpSignupBodySchema.safeParse(call().body).success).toBe(true);
    // Before any sign-in: the call names no organization.
    expect(call().headers.has("X-Organization-Id")).toBe(false);
    onlyInBody(TOKEN);
  });

  it("looks a typed code up with the code in the body alone", async () => {
    apiFetch.mockResolvedValue(json({ id: "su1", status: "unclaimed" }));
    await verify(CODE);
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/signups/verify");
    expect(call().body).toEqual({ code: CODE });
    expect(verifySignupBodySchema.safeParse(call().body).success).toBe(true);
    // The API finds the sign-up by the person alone. The page's address
    // names no organization, and the call adds none.
    expect(call().headers.has("X-Organization-Id")).toBe(false);
    onlyInBody(CODE);
  });

  it("claims by the link's token, in the organization the person picked", async () => {
    apiFetch.mockResolvedValue(json({ id: "su1", status: "claimed" }));
    await claim(
      "su1",
      { claimToken: TOKEN },
      { as: "device", vault: { id: "v1" }, manage: true },
      "org-1",
    );
    expect(call().method).toBe("POST");
    expect(call().path).toBe("/v2/signups/su1/claim");
    expect(call().body).toEqual({
      claimToken: TOKEN,
      as: "device",
      vault: { id: "v1" },
      manage: true,
    });
    expect(claimSignupBodySchema.safeParse(call().body).success).toBe(true);
    expect(call().headers.get("X-Organization-Id")).toBe("org-1");
    onlyInBody(TOKEN);
  });

  it("claims by the typed code, and never sends both proofs", async () => {
    apiFetch.mockResolvedValue(json({ id: "su1", status: "claimed" }));
    await claim(
      "su1",
      { code: CODE },
      { as: "machine", vault: { new: true }, name: "Muse" },
      "o2",
    );
    expect(call().body).toEqual({
      code: CODE,
      as: "machine",
      vault: { new: true },
      name: "Muse",
    });
    expect(claimSignupBodySchema.safeParse(call().body).success).toBe(true);
    expect(call().headers.get("X-Organization-Id")).toBe("o2");
    onlyInBody(CODE);
  });

  it("keeps an id from adding a segment to the address", async () => {
    apiFetch.mockResolvedValue(json({}));
    await claim(
      "a/b?c",
      { code: CODE },
      { as: "device", vault: { id: "v1" } },
      "o",
    );
    expect(call().path).toBe("/v2/signups/a%2Fb%3Fc/claim");
  });

  it("refuses to claim with no organization, before any request", () => {
    expect(() =>
      claim("su1", { code: CODE }, { as: "device", vault: { id: "v1" } }, ""),
    ).toThrow("No organization to ask in.");
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("throws the API's refusal, with its wait", async () => {
    apiFetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "rate_limited",
            message: "Too many wrong codes.",
            details: [],
            requestId: "req-1",
          },
        }),
        { status: 429, headers: { "Retry-After": "900" } },
      ),
    );
    const refused = await verify(CODE).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(V2ApiError);
    expect(refused).toMatchObject({ status: 429, retryAfterSeconds: 900 });
  });

  it("tells the bound-address refusal from the other 403s by its detail", async () => {
    const refusal = async (details: unknown[]) => {
      apiFetch.mockResolvedValueOnce(
        json(
          {
            error: {
              code: "forbidden",
              message: "No.",
              details,
              requestId: "req-1",
            },
          },
          403,
        ),
      );
      return verify(CODE).catch((error: unknown) => error);
    };
    const bound = { field: "email", issue: "bound_elsewhere", message: "No." };
    expect(isBoundElsewhere(await refusal([bound]))).toBe(true);
    expect(isBoundElsewhere(await refusal([]))).toBe(false);
    expect(isBoundElsewhere(new Error("No."))).toBe(false);
  });
});
