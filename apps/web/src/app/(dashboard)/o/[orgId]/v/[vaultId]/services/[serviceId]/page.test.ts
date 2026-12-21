import { describe, expect, it, vi } from "vitest";

const redirect = vi.hoisted(() =>
  vi.fn((to: string): never => {
    throw new Error(`redirect:${to}`);
  }),
);
vi.mock("next/navigation", () => ({ redirect }));

const { default: ServicePage } = await import("./page");

const landing = (search: Record<string, string | string[]> = {}) =>
  ServicePage({
    params: Promise.resolve({ orgId: "o1", vaultId: "v1", serviceId: "svc 1" }),
    searchParams: Promise.resolve(search),
  }).then(
    () => null,
    (thrown: Error) => thrown.message.replace("redirect:", ""),
  );

// A service's old address, in bookmarks and in links agents were given.
describe("a service's old page", () => {
  it("forwards to the service's panel over its vault's Services", async () => {
    expect(await landing()).toBe("/o/o1/v/v1/services?open=svc+1");
  });

  it("keeps what the old link asked for: the permissions, or Reconnect", async () => {
    expect(await landing({ permissions: "1" })).toBe(
      "/o/o1/v/v1/services?open=svc+1&panel=permissions",
    );
    expect(await landing({ reconnect: "1" })).toBe(
      "/o/o1/v/v1/services?open=svc+1&reconnect=1",
    );
  });

  it("carries nothing else across", async () => {
    expect(
      await landing({ permissions: "0", next: "https://evil.example" }),
    ).toBe("/o/o1/v/v1/services?open=svc+1");
    expect(await landing({ reconnect: ["1", "1"] })).toBe(
      "/o/o1/v/v1/services?open=svc+1",
    );
  });
});
