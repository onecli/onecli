import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The agents client is thin (URLs only), but its paths take an id that can
 * arrive DECODED from the URL (`useParams`), so the encoding is the one
 * behavior worth pinning.
 */

const apiGet = vi.fn();
const apiUpload = vi.fn();
vi.mock("@/lib/api-fetch", () => ({
  apiUpload: (...args: unknown[]) => apiUpload(...args),
}));
vi.mock("./client", async (importOriginal) => ({
  // The pure helpers (`workspaceScope`) stay real; only the transport is
  // replaced.
  ...(await importOriginal<typeof import("./client")>()),
  apiGet: (...args: unknown[]) => apiGet(...args),
  apiPost: vi.fn(),
}));

const { get, uploadImage } = await import("./agents");

beforeEach(() => {
  apiGet.mockReset();
  apiUpload.mockReset();
});

describe("agents client paths", () => {
  it("encodes the detail id — a crafted segment must not re-aim the path", async () => {
    apiGet.mockResolvedValueOnce({});
    await get("../org/keys");
    expect(apiGet.mock.calls[0]?.[0]).toBe("/v1/agents/..%2Forg%2Fkeys");
  });

  it("uploads the avatar to the encoded image path with the file's type", async () => {
    apiUpload.mockResolvedValueOnce(
      new Response(JSON.stringify({ imageUrl: "u" }), { status: 200 }),
    );
    const file = new Blob(["x"], { type: "image/jpeg" });
    await uploadImage("a b", file);
    expect(apiUpload).toHaveBeenCalledWith("/v1/agents/a%20b/image", file, {
      contentType: "image/jpeg",
    });
  });
});
