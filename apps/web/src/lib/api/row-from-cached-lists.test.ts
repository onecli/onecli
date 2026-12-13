// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { rowFromCachedLists } from "./row-from-cached-lists";

const LISTS = ["v2", "services", "list"] as const;

const withPages = () => {
  const client = new QueryClient();
  client.setQueryData([...LISTS, "v1", null], {
    data: [
      { id: "svc-1", name: "First" },
      { id: "i2", name: "Second" },
    ],
    nextCursor: "c2",
  });
  client.setQueryData([...LISTS, "v1", "c2"], {
    data: [{ id: "i3", name: "Third" }],
    nextCursor: null,
  });
  // Paged another way (Recently deleted): skipped, not misread.
  client.setQueryData([...LISTS, "deleted", "v1"], {
    pages: [{ data: [{ id: "i9" }] }],
    pageParams: [null],
  });
  // Another family of keys altogether: never searched.
  client.setQueryData(["v2", "agent-sessions", "list"], {
    data: [{ id: "sess-1", name: "Session" }],
    nextCursor: null,
  });
  return client;
};

describe("rowFromCachedLists", () => {
  it("finds a row the person has seen, on any cached page", () => {
    const client = withPages();
    expect(rowFromCachedLists(client, LISTS, "i2")).toEqual({
      id: "i2",
      name: "Second",
    });
    expect(rowFromCachedLists(client, LISTS, "i3")).toEqual({
      id: "i3",
      name: "Third",
    });
  });

  it("finds nothing for an id no list holds, or under another key", () => {
    const client = withPages();
    expect(rowFromCachedLists(client, LISTS, "nope")).toBeUndefined();
    expect(rowFromCachedLists(client, LISTS, "sess-1")).toBeUndefined();
  });

  it("skips data that is not a page of rows", () => {
    expect(rowFromCachedLists(withPages(), LISTS, "i9")).toBeUndefined();
  });

  it("asks nothing for an empty id", () => {
    expect(rowFromCachedLists(withPages(), LISTS, "")).toBeUndefined();
  });
});
