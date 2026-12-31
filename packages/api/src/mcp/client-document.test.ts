import { Response as NetworkResponse } from "undici";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  safeFetch,
  type AddressLookup,
  type SafeFetcher,
  type SafeFetchResult,
} from "../lib/safe-fetch";
import {
  MAX_ADDRESS_LENGTH,
  isClientId,
  isReturnAddress,
  listsReturnAddress,
  readClientDocument,
  type ClientDocument,
} from "./client-document";

// The network under the guarded fetch: what the app's address answers. The
// guards themselves (https only, public addresses, no redirects, the size
// cap) are the real ones.
const network = vi.hoisted(() => ({
  fetch: vi.fn<typeof import("undici").fetch>(),
}));

vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: network.fetch,
}));

const publicAddress: AddressLookup = async () => [
  { address: "93.184.216.34", family: 4 },
];

/** The guarded fetch, with the app's host at a public address. */
const guarded: SafeFetcher = (url) => safeFetch(url, publicAddress);

/** A fetcher that answers one thing, and counts its calls. */
const answering = (result: SafeFetchResult) =>
  vi.fn<SafeFetcher>(async () => result);

const RETURN = "https://app.example.com/callback";

/** A document's body. Each test reads a client id of its own: a good
 *  document is kept by the process, by client id. */
const bodyOf = (
  clientId: string,
  more: { redirect_uris?: unknown; client_name?: unknown } = {},
) => JSON.stringify({ client_id: clientId, redirect_uris: [RETURN], ...more });

let made = 0;
const newClientId = () => `https://app-${++made}.example.com/client.json`;

beforeEach(() => {
  network.fetch.mockReset();
});

describe("isClientId", () => {
  it.each([
    "https://app.example.com/client.json",
    "https://app.example.com:8443/oauth/client",
    "https://app.example.com/client.json?v=2",
  ])("takes %s", (value) => {
    expect(isClientId(value)).toBe(true);
  });

  it.each([
    ["plain http", "http://app.example.com/client.json"],
    ["http on this computer", "http://localhost/client.json"],
    ["no path of its own", "https://app.example.com/"],
    ["no path at all", "https://app.example.com"],
    ["a fragment", "https://app.example.com/client.json#x"],
    ["a name and password", "https://me:pw@app.example.com/client.json"],
    ["a name alone", "https://me@app.example.com/client.json"],
    ["a .. segment", "https://app.example.com/a/../client.json"],
    ["an upper case host", "https://APP.example.com/client.json"],
    ["the default port spelled out", "https://app.example.com:443/client.json"],
    ["a space around it", " https://app.example.com/client.json"],
    ["another scheme", "javascript:alert(1)"],
    ["no scheme", "app.example.com/client.json"],
    ["nothing", ""],
  ])("refuses one with %s", (_what, value) => {
    expect(isClientId(value)).toBe(false);
  });

  it("takes an address at the longest length, and refuses one over it", () => {
    const start = "https://app.example.com/";
    const atLimit = start + "a".repeat(MAX_ADDRESS_LENGTH - start.length);
    expect(isClientId(atLimit)).toBe(true);
    expect(isClientId(`${atLimit}a`)).toBe(false);
  });
});

describe("isReturnAddress", () => {
  it.each([
    "https://app.example.com/callback",
    "https://app.example.com",
    "https://app.example.com/callback?from=onecli",
    "http://localhost/callback",
    "http://localhost:53124/callback",
    "http://127.0.0.1:8976/oauth/callback",
    "http://[::1]:3000/callback",
  ])("takes %s", (value) => {
    expect(isReturnAddress(value)).toBe(true);
  });

  it.each([
    ["plain http off this computer", "http://app.example.com/callback"],
    ["a host that starts as localhost", "http://localhost.example.com/cb"],
    ["another loopback address", "http://127.0.0.2/callback"],
    ["javascript:", "javascript:alert(document.cookie)"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["an app's own scheme", "cursor://oauth/callback"],
    ["a fragment", "https://app.example.com/callback#x"],
    ["a name and password", "https://me:pw@app.example.com/callback"],
    ["a name on this computer", "http://me@localhost/callback"],
    ["no scheme", "app.example.com/callback"],
    ["nothing", ""],
  ])("refuses %s", (_what, value) => {
    expect(isReturnAddress(value)).toBe(false);
  });

  it("refuses an address over the longest length", () => {
    const start = "https://app.example.com/";
    const atLimit = start + "a".repeat(MAX_ADDRESS_LENGTH - start.length);
    expect(isReturnAddress(atLimit)).toBe(true);
    expect(isReturnAddress(`${atLimit}a`)).toBe(false);
  });
});

describe("readClientDocument", () => {
  it("reads a good document through the guarded fetch", async () => {
    const clientId = newClientId();
    network.fetch.mockResolvedValue(
      new NetworkResponse(bodyOf(clientId, { client_name: "  Example  " })),
    );
    expect(await readClientDocument(clientId, guarded)).toEqual({
      ok: true,
      document: {
        clientId,
        redirectUris: [RETURN],
        claimedName: "Example",
      },
    });
    expect(String(network.fetch.mock.calls[0]?.[0])).toBe(clientId);
  });

  it("never follows a redirect: the address that redirects is unreachable", async () => {
    const clientId = newClientId();
    network.fetch.mockResolvedValue(
      new NetworkResponse(null, {
        status: 302,
        headers: { location: "https://elsewhere.example.com/client.json" },
      }),
    );
    expect(await readClientDocument(clientId, guarded)).toEqual({
      ok: false,
      issue: "unreachable",
    });
    expect(network.fetch).toHaveBeenCalledTimes(1);
    expect(network.fetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("takes no document that is too large", async () => {
    const clientId = newClientId();
    network.fetch.mockResolvedValue(
      new NetworkResponse(
        bodyOf(clientId, { client_name: "a".repeat(1_000_000) }),
      ),
    );
    expect(await readClientDocument(clientId, guarded)).toEqual({
      ok: false,
      issue: "unreachable",
    });
  });

  it("asks nothing of an address that is not https", async () => {
    expect(
      await readClientDocument("http://app.example.com/client.json", guarded),
    ).toEqual({ ok: false, issue: "unreachable" });
    expect(network.fetch).not.toHaveBeenCalled();
  });

  it("asks nothing of a host at a private address", async () => {
    const inside: AddressLookup = async () => [
      { address: "10.0.0.5", family: 4 },
    ];
    expect(
      await readClientDocument(newClientId(), (url) => safeFetch(url, inside)),
    ).toEqual({ ok: false, issue: "unreachable" });
    expect(network.fetch).not.toHaveBeenCalled();
  });

  it.each([404, 500, 204])("an answer of %i is unreachable", async (status) => {
    const clientId = newClientId();
    const fetcher = answering({ ok: true, status, body: bodyOf(clientId) });
    expect(await readClientDocument(clientId, fetcher)).toEqual({
      ok: false,
      issue: "unreachable",
    });
  });

  it("a document that names another client id is invalid", async () => {
    const clientId = newClientId();
    const fetcher = answering({
      ok: true,
      status: 200,
      body: bodyOf("https://claude.ai/oauth/mcp-oauth-client-metadata"),
    });
    expect(await readClientDocument(clientId, fetcher)).toEqual({
      ok: false,
      issue: "invalid",
    });
  });

  it.each([
    ["not JSON", "<html>Not found</html>"],
    ["empty", ""],
    ["JSON that is not an object", '"a document"'],
    ["null", "null"],
  ])("a body that is %s is invalid", async (_what, body) => {
    const fetcher = answering({ ok: true, status: 200, body });
    expect(await readClientDocument(newClientId(), fetcher)).toEqual({
      ok: false,
      issue: "invalid",
    });
  });

  it.each([
    ["no return address", { redirect_uris: [] }],
    ["no list of them", { redirect_uris: undefined }],
    ["one return address as a string", { redirect_uris: RETURN }],
    ["a return address that is not a string", { redirect_uris: [7] }],
    ["a name that is not a string", { client_name: { en: "Example" } }],
  ])("a document with %s is invalid", async (_what, more) => {
    const clientId = newClientId();
    const fetcher = answering({
      ok: true,
      status: 200,
      body: bodyOf(clientId, more),
    });
    expect(await readClientDocument(clientId, fetcher)).toEqual({
      ok: false,
      issue: "invalid",
    });
  });

  it("a document with no client id of its own is invalid", async () => {
    const fetcher = answering({
      ok: true,
      status: 200,
      body: JSON.stringify({ redirect_uris: [RETURN] }),
    });
    expect(await readClientDocument(newClientId(), fetcher)).toEqual({
      ok: false,
      issue: "invalid",
    });
  });

  it("cuts the name an app gives itself to 80 characters", async () => {
    const clientId = newClientId();
    const fetcher = answering({
      ok: true,
      status: 200,
      body: bodyOf(clientId, { client_name: "n".repeat(200) }),
    });
    const answer = await readClientDocument(clientId, fetcher);
    expect(answer.ok && answer.document.claimedName).toBe("n".repeat(80));
  });

  it("reads a name as one line with nothing invisible in it", async () => {
    const clientId = newClientId();
    const fetcher = answering({
      ok: true,
      status: 200,
      // A direction override, a line break and a zero-width space: each a
      // way to make the name on the consent page read as other words.
      body: bodyOf(clientId, {
        client_name: "Live\u202eCheck\nfrom\u200bAcme",
      }),
    });
    const answer = await readClientDocument(clientId, fetcher);
    expect(answer.ok && answer.document.claimedName).toBe(
      "Live Check from Acme",
    );
  });

  it.each([
    ["none", undefined],
    ["an empty one", ""],
    ["spaces only", "   "],
    ["invisible characters only", "\u202e\u200b"],
  ])("reads %s as no name", async (_what, name) => {
    const clientId = newClientId();
    const fetcher = answering({
      ok: true,
      status: 200,
      body: bodyOf(clientId, { client_name: name }),
    });
    const answer = await readClientDocument(clientId, fetcher);
    expect(answer.ok && answer.document.claimedName).toBeNull();
  });

  describe("what the process keeps", () => {
    const NOW = Date.parse("2026-12-23T12:00:00Z");
    const MINUTE = 60 * 1000;

    it("a document read again within five minutes is not fetched again", async () => {
      const clientId = newClientId();
      const fetcher = answering({
        ok: true,
        status: 200,
        body: bodyOf(clientId),
      });
      const first = await readClientDocument(clientId, fetcher, NOW);
      const second = await readClientDocument(
        clientId,
        fetcher,
        NOW + 5 * MINUTE - 1,
      );
      expect(second).toEqual(first);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it("after five minutes it is fetched again", async () => {
      const clientId = newClientId();
      const fetcher = answering({
        ok: true,
        status: 200,
        body: bodyOf(clientId),
      });
      await readClientDocument(clientId, fetcher, NOW);
      await readClientDocument(clientId, fetcher, NOW + 5 * MINUTE);
      expect(fetcher).toHaveBeenCalledTimes(2);
    });

    it("a failure is not kept: the next read asks again", async () => {
      const clientId = newClientId();
      const down = answering({ ok: false, reason: "Request failed" });
      expect(await readClientDocument(clientId, down, NOW)).toEqual({
        ok: false,
        issue: "unreachable",
      });
      const up = answering({ ok: true, status: 200, body: bodyOf(clientId) });
      expect((await readClientDocument(clientId, up, NOW)).ok).toBe(true);
      expect(up).toHaveBeenCalledTimes(1);
    });

    it("an invalid document is not kept either", async () => {
      const clientId = newClientId();
      const wrong = answering({ ok: true, status: 200, body: "{}" });
      await readClientDocument(clientId, wrong, NOW);
      await readClientDocument(clientId, wrong, NOW);
      expect(wrong).toHaveBeenCalledTimes(2);
    });

    it("keeps 256 documents, and drops the oldest for one more", async () => {
      const ids = Array.from({ length: 257 }, newClientId);
      const fetcher = vi.fn<SafeFetcher>(async (url) => ({
        ok: true,
        status: 200,
        body: bodyOf(url),
      }));
      for (const id of ids) await readClientDocument(id, fetcher, NOW);
      expect(fetcher).toHaveBeenCalledTimes(257);
      // The newest 256 are still held. The first one read is gone.
      await readClientDocument(ids[1] ?? "", fetcher, NOW);
      await readClientDocument(ids[256] ?? "", fetcher, NOW);
      expect(fetcher).toHaveBeenCalledTimes(257);
      await readClientDocument(ids[0] ?? "", fetcher, NOW);
      expect(fetcher).toHaveBeenCalledTimes(258);
    });
  });
});

describe("listsReturnAddress", () => {
  const documentWith = (...redirectUris: string[]): ClientDocument => ({
    clientId: "https://app.example.com/client.json",
    redirectUris,
    claimedName: null,
  });

  it("is true for an address the document lists", () => {
    expect(
      listsReturnAddress(
        documentWith("https://other.example.com/cb", RETURN),
        RETURN,
      ),
    ).toBe(true);
  });

  it.each([
    ["another host", "https://evil.example.com/callback"],
    ["another path", "https://app.example.com/callback/more"],
    ["a query added", `${RETURN}?next=x`],
    ["a trailing slash", `${RETURN}/`],
    ["a port", "https://app.example.com:8443/callback"],
    ["plain http", "http://app.example.com/callback"],
    ["upper case", "https://app.example.com/CALLBACK"],
  ])("is false for a listed address with %s", (_what, asked) => {
    expect(listsReturnAddress(documentWith(RETURN), asked)).toBe(false);
  });

  it.each([
    ["http://localhost/callback", "http://localhost:53124/callback"],
    ["http://localhost:3000/callback", "http://localhost:53124/callback"],
    ["http://127.0.0.1/callback", "http://127.0.0.1:8976/callback"],
    ["http://127.0.0.1:1/callback", "http://127.0.0.1/callback"],
    ["http://[::1]/callback", "http://[::1]:4000/callback"],
    ["http://localhost/cb?app=1", "http://localhost:9/cb?app=1"],
  ])(
    "on this computer, %s lists %s: the port is not compared",
    (listed, asked) => {
      expect(listsReturnAddress(documentWith(listed), asked)).toBe(true);
    },
  );

  it.each([
    ["another path", "http://localhost/callback", "http://localhost:9/other"],
    [
      "a query added",
      "http://localhost/callback",
      "http://localhost:9/callback?x=1",
    ],
    [
      "another name for this computer",
      "http://localhost/callback",
      "http://127.0.0.1:9/callback",
    ],
    [
      "https where http is listed",
      "http://localhost/callback",
      "https://localhost:9/callback",
    ],
    [
      "http where https is listed",
      "https://localhost/callback",
      "http://localhost:9/callback",
    ],
  ])("on this computer, %s is still not listed", (_what, listed, asked) => {
    expect(listsReturnAddress(documentWith(listed), asked)).toBe(false);
  });

  it("off this computer the port is compared", () => {
    expect(
      listsReturnAddress(
        documentWith("https://app.example.com:8443/callback"),
        "https://app.example.com:9443/callback",
      ),
    ).toBe(false);
  });

  it("is false for an address a browser may not be sent to, listed or not", () => {
    const script = "javascript:alert(1)";
    expect(listsReturnAddress(documentWith(script), script)).toBe(false);
    const plain = "http://app.example.com/callback";
    expect(listsReturnAddress(documentWith(plain), plain)).toBe(false);
  });

  it("is not thrown off by a listed entry that is not an address", () => {
    expect(
      listsReturnAddress(
        documentWith("not an address", "http://localhost/callback"),
        "http://localhost:53124/callback",
      ),
    ).toBe(true);
  });
});
