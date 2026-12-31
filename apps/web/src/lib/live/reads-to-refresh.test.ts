import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import { refreshReads } from "./reads-to-refresh";

const keys = queryKeysFor({ organizationId: "team" });
const v = keys.v2;
const notice = { event: "activity" as const, vaultIds: ["work"] };

it("refreshes the affected vault and aggregate reads, not another vault or organization", () => {
  const client = new QueryClient();
  const affected = [
    v.usage.summary(4, {}),
    v.usage.summary(14, { vault: "work" }),
    v.activity.list({ vault: "work", session: "build" }, "cursor"),
    v.activity.list({}, null),
    v.agentSessions.list(null, null, "", null),
    v.agentSessions.detail("build"),
    v.agentSessions.list("work", null, "ci", null),
    v.approvals.list(null),
    v.approvals.list("work"),
    v.vaults.list("", null),
    // What the notice that an app needs a new sign-in is drawn from.
    v.vaults.detail("work"),
    v.services.everyApp("work"),
  ];
  const unaffected = [
    v.vaults.detail("home"),
    v.services.everyApp("home"),
    v.services.every("work"),
    v.services.page("work", null, { kind: "app" }),
    v.usage.summary(30, { vault: "home" }),
    v.usage.vaultNames(),
    v.activity.list({ vault: "home" }, null),
    v.agentSessions.list("home", null, "", null),
    v.approvals.list("home"),
    v.agentSessions.detail("personal"),
    v.services.list("work"),
    queryKeysFor({ organizationId: "other" }).v2.activity.list({}, null),
  ];
  for (const key of [...affected, ...unaffected]) client.setQueryData(key, []);
  client.setQueryData(v.agentSessions.detail("personal"), { vaultId: "home" });
  refreshReads(client, keys, notice);
  for (const key of affected)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of unaffected)
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
});

it("resyncs every read of requests, and nothing else", () => {
  const client = new QueryClient();
  const requests = [
    v.usage.summary(14, { vault: "home" }),
    v.activity.list({}, null),
    v.agentSessions.detail("build"),
    v.approvals.list("work"),
    v.vaults.list("", null),
    v.vaults.detail("work"),
    v.services.everyApp("home"),
  ];
  const others = [
    v.vaults.picker(""),
    v.services.every("work"),
    v.services.list("work"),
    v.usage.vaultNames(),
    queryKeysFor({ organizationId: "other" }).v2.activity.list({}, null),
  ];
  for (const key of [...requests, ...others]) client.setQueryData(key, []);
  refreshReads(client, keys, { event: "resync" });
  for (const key of requests)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  for (const key of others)
    expect(client.getQueryState(key)?.isInvalidated).toBe(false);
});

// The page and its stream open together. A request can land after the page's
// read looked at the log and before the stream was listening: no notice will
// ever name it, so the stream's first notice has to bring it in.
it("a stream that opens while a page loads reads it once more, so nothing in between is missed", async () => {
  const client = new QueryClient();
  let answer!: (rows: string[]) => void;
  const beforeTheRequest = new Promise<string[]>((resolve) => {
    answer = resolve;
  });
  const queryFn = vi
    .fn()
    .mockReturnValueOnce(beforeTheRequest)
    .mockResolvedValue(["the request"]);
  const queryKey = v.activity.list({ vault: "work" }, null);
  const observer = new QueryObserver(client, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  refreshReads(client, keys, { event: "resync" });
  answer([]);
  await vi.waitFor(() =>
    expect(client.getQueryData(queryKey)).toEqual(["the request"]),
  );
  expect(queryFn).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("lets a slow read finish and follows a burst with one more read", async () => {
  const client = new QueryClient();
  let release!: (value: number) => void;
  const slow = new Promise<number>((resolve) => {
    release = resolve;
  });
  const queryFn = vi.fn().mockReturnValueOnce(slow).mockResolvedValue(2);
  const queryKey = v.activity.list({}, null);
  const observer = new QueryObserver(client, { queryKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  for (let i = 0; i < 5; i++) refreshReads(client, keys, notice);
  expect(queryFn).toHaveBeenCalledTimes(1);
  release(1);
  await vi.waitFor(() => expect(client.getQueryData(queryKey)).toBe(2));
  expect(queryFn).toHaveBeenCalledTimes(2);
  unsubscribe();
});
