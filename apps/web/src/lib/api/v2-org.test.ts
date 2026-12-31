import { afterEach, describe, expect, it, vi } from "vitest";
import { orgNameBodySchema } from "@onecli/api/lib/openapi/org";
import { specOperation } from "./spec-for-tests";

/**
 * The owner's writes on `/v2/org`. Each one acts on the organization named
 * in `X-Organization-Id`, so each must name the one the screen shows, and
 * never an empty one: the API reads that as the person's default.
 */

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
const apiUpload = vi.hoisted(() =>
  vi.fn<
    (
      path: string,
      body: Blob,
      options: { contentType?: string; headers?: Record<string, string> },
    ) => Promise<Response>
  >(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch, apiUpload }));

const { create, remove, removeLogo, rename, setLogo } =
  await import("./v2-org");
const { V2ApiError } = await import("./v2-client");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => {
  const path = apiFetch.mock.calls[n]?.[0] ?? "";
  const init = apiFetch.mock.calls[n]?.[1];
  return {
    path,
    method: init?.method ?? "GET",
    organization: new Headers(init?.headers).get("X-Organization-Id"),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  };
};

const IMAGE = new Blob(["png"], { type: "image/png" });

afterEach(() => {
  apiFetch.mockReset();
  apiUpload.mockReset();
});

describe("/v2/org client", () => {
  it("renames the organization it is given", async () => {
    apiFetch.mockResolvedValue(json({ id: "org-1", name: "Acme" }));
    await rename("org-1", "Acme");
    expect(call()).toEqual({
      path: "/v2/org",
      method: "PATCH",
      organization: "org-1",
      body: { name: "Acme" },
    });
    expect(orgNameBodySchema.safeParse(call().body).success).toBe(true);
    specOperation("PATCH", call().path);
  });

  it("deletes the organization it is given", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await remove("org-2");
    expect(call()).toEqual({
      path: "/v2/org",
      method: "DELETE",
      organization: "org-2",
      body: undefined,
    });
    specOperation("DELETE", call().path);
  });

  it("sends a new image as the body, for the organization it is given", async () => {
    apiUpload.mockResolvedValue(json({ logoUrl: "/logo.png" }));
    expect(await setLogo("org-1", IMAGE)).toEqual({ logoUrl: "/logo.png" });
    expect(apiUpload.mock.calls).toEqual([
      [
        "/v2/org/logo",
        IMAGE,
        {
          contentType: "image/png",
          headers: { "X-Organization-Id": "org-1" },
        },
      ],
    ]);
    specOperation("PUT", "/v2/org/logo");
  });

  it("removes the image of the organization it is given", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await removeLogo("org-1");
    expect(call()).toMatchObject({
      path: "/v2/org/logo",
      method: "DELETE",
      organization: "org-1",
    });
    specOperation("DELETE", call().path);
  });

  it.each(["", "  "])(
    "sends nothing for an empty organization (%j)",
    async (org) => {
      const writes = [
        () => rename(org, "Acme"),
        () => remove(org),
        () => setLogo(org, IMAGE),
        () => removeLogo(org),
      ];
      for (const write of writes)
        await expect((async () => write())()).rejects.toThrow(
          "No organization to ask in.",
        );
      expect(apiFetch).not.toHaveBeenCalled();
      expect(apiUpload).not.toHaveBeenCalled();
    },
  );

  it("makes an organization with no scope of its own: the route reads the person alone", async () => {
    apiFetch.mockResolvedValue(json({ id: "org-9", name: "New" }, 201));
    await create("New");
    expect(call()).toEqual({
      path: "/v2/organizations",
      method: "POST",
      organization: null,
      body: { name: "New" },
    });
    specOperation("POST", call().path);
  });

  it("throws a refusal as a V2ApiError with its status, an image's too", async () => {
    const refused = () =>
      json({ error: { code: "forbidden", message: "no", details: [] } }, 403);
    apiFetch.mockResolvedValue(refused());
    await expect(remove("org-1")).rejects.toMatchObject({ status: 403 });
    apiUpload.mockResolvedValue(refused());
    const error: unknown = await setLogo("org-1", IMAGE).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 403 });
  });
});
