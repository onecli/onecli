import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { describe, expect } from "vitest";

import {
  decideApproval,
  flushVaultCache,
  pendingApprovalsNow,
  type PendingApproval,
} from "../src/control.js";
import { chooseTools, type WorldSpec } from "../src/fixtures.js";
import type { GatewayHandle } from "../src/gateway.js";
import { savePermissions } from "../src/permissions.js";
import {
  commitFile,
  gitProxy,
  hasGit,
  runGit,
  startGitHubStandIn,
  type GitHubStandIn,
  type GitRun,
} from "../src/git.js";
import { runId, runWords } from "../src/kept.js";
import { startHeldRequest, throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The real git CLI through the real gateway.
 *
 * git talks to `http://github.com/acme/web.git` with the gateway as its
 * proxy. The gateway matches GitHub, decides, injects the service's token
 * and sends the call on to a local `git http-backend` (src/git.ts) that
 * stands in for github.com. So what is proven here is what an agent sees:
 * how many approvals a clone, a fetch and a push take, the words git
 * prints when the gateway refuses, and which service a call uses.
 */

const FIRST_TOKEN = "gho_gitCliFirstAccount";
const SECOND_TOKEN = "gho_gitCliSecondAccount";
const REMOTE = "http://github.com/acme/web.git";

const GITHUB = {
  provider: "github",
  credentials: { access_token: FIRST_TOKEN },
};

if (!hasGit) {
  console.warn("skipping the git CLI scenes: git is not installed");
}

interface Git {
  readonly cx: Cx;
  readonly gw: GatewayHandle;
  readonly up: GitHubStandIn;
  /** A fresh folder to clone into. */
  readonly work: string;
  /** git through the gateway with this scene's session. */
  run(cwd: string, args: string[], user?: string): Promise<GitRun>;
}

/** What git printed of OneCLI's words, its broken lines as one text. */
const said = (stderr: string): string =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("remote: OneCLI: "))
    .map((line) => line.slice("remote: OneCLI: ".length).trim())
    .join(" ");

/** Seed `world`, start the stand-in and a gateway that reaches it. */
const withGit = async (
  cx: Cx,
  world: WorldSpec,
  body: (git: Git) => Promise<void>,
): Promise<void> => {
  await cx.seed(world);
  const up = await startGitHubStandIn({
    first: FIRST_TOKEN,
    second: SECOND_TOKEN,
  });
  try {
    const gw = await cx.startGateway({
      env: { HTTP_PROXY: up.url, HTTPS_PROXY: up.url, NO_PROXY: "127.0.0.1" },
    });
    await body({
      cx,
      gw,
      up,
      work: up.work,
      run: (cwd, args, user) =>
        runGit(
          cwd,
          args,
          gitProxy(gw.origin, cx.ids.sessionToken, user),
          up.home,
        ),
    });
  } finally {
    await up.close();
  }
};

/**
 * Decide every approval that shows up while `running` git has not ended,
 * and return what was held, in order.
 */
const decideWhile = async (
  git: Git,
  running: Promise<GitRun>,
  decision: "approve" | "deny",
): Promise<{ run: GitRun; held: PendingApproval[] }> => {
  let ended = false;
  void running.then(() => (ended = true));
  const held: PendingApproval[] = [];
  while (!ended) {
    for (const row of await pendingApprovalsNow(git.gw, git.cx.ids.apiKey)) {
      if (held.some((h) => h.id === row.id)) continue;
      held.push(row);
      await decideApproval(git.gw, git.cx.ids.apiKey, row.id, decision);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { run: await running, held };
};

/** No approval is waiting. */
const expectNothingPending = async (git: Git): Promise<void> => {
  expect(await pendingApprovalsNow(git.gw, git.cx.ids.apiKey)).toEqual([]);
};

const lfsBatch = (operation: "download" | "upload"): string =>
  JSON.stringify({
    operation,
    transfers: ["basic"],
    objects: [{ oid: "a".repeat(64), size: 2048 }],
  });

/** `git -c` arguments that pin the call to one GitHub service. */
const pinned = (serviceId: string): string[] => [
  "-c",
  `http.http://github.com/.extraHeader=x-onecli-service-id: ${serviceId}`,
];

describe.skipIf(!hasGit)("git CLI through the gateway", () => {
  scenario(
    "clone and push at ask: one approval each, and a fetch rides the clone's",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            ask: ["git_clone", "git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          // One approval, then the discovery and the pack both go.
          const clone = await decideWhile(
            git,
            git.run(git.work, ["clone", REMOTE, "web"]),
            "approve",
          );
          expect(clone.run.code, clone.run.stderr).toBe(0);
          expect(clone.held).toHaveLength(1);
          const cloned = git.up.take();
          expect(cloned.map((s) => s.auth)).not.toContain("missing");
          expect(cloned.some((s) => s.path.endsWith("/git-upload-pack"))).toBe(
            true,
          );

          // The clone's approval covers a fetch of the same repository.
          const repo = join(git.work, "web");
          const fetch = await decideWhile(
            git,
            git.run(repo, ["fetch"]),
            "approve",
          );
          expect(fetch.run.code, fetch.run.stderr).toBe(0);
          expect(fetch.held).toHaveLength(0);

          // A push asks once: its discovery passes, its pack is held.
          commitFile(repo, "change.txt");
          git.up.take();
          const push = await decideWhile(
            git,
            git.run(repo, ["push", "origin", "HEAD:refs/heads/feature"]),
            "approve",
          );
          expect(push.run.code, push.run.stderr).toBe(0);
          expect(push.held).toHaveLength(1);
          expect(push.held[0]?.method).toBe("POST");
          expect(push.held[0]?.url).toContain("/git-receive-pack");
          expect(
            git.up.take().some((s) => s.path.endsWith("/git-receive-pack")),
          ).toBe(true);

          // Git LFS: a download batch rides the clone's approval.
          const download = await throughProxy(git.gw.origin, {
            method: "POST",
            url: `${REMOTE}/info/lfs/objects/batch`,
            token: cx.ids.sessionToken,
            headers: { "content-type": "application/vnd.git-lfs+json" },
            body: lfsBatch("download"),
          });
          expect(download.status).toBe(200);
          // So does the lock check a push makes first.
          const verify = await throughProxy(git.gw.origin, {
            method: "POST",
            url: `${REMOTE}/info/lfs/locks/verify`,
            token: cx.ids.sessionToken,
            headers: { "content-type": "application/vnd.git-lfs+json" },
            body: "{}",
          });
          expect(verify.status).toBe(200);
          await expectNothingPending(git);

          // An upload batch asks as a push does, on a card of its own.
          const upload = await startHeldRequest(
            git.gw.origin,
            {
              method: "POST",
              url: `${REMOTE}/info/lfs/objects/batch`,
              token: cx.ids.sessionToken,
              headers: { "content-type": "application/vnd.git-lfs+json" },
              body: lfsBatch("upload"),
            },
            500,
          );
          const [card] = await pendingApprovalsNow(git.gw, cx.ids.apiKey);
          expect(card?.summary?.action).toMatch(/Git LFS upload/);
          await decideApproval(git.gw, cx.ids.apiKey, card?.id ?? "", "deny");
          expect((await upload.response).status).toBe(403);
        },
      );
    },
    120_000,
  );

  scenario(
    "clone at ask and push never: an approved Git LFS download goes",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          // Every tool not chosen is never, git_push among them.
          ...chooseTools("github", {
            ask: ["git_clone"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const batch = (operation: "download" | "upload") => ({
            method: "POST",
            url: `${REMOTE}/info/lfs/objects/batch`,
            token: cx.ids.sessionToken,
            headers: { "content-type": "application/vnd.git-lfs+json" },
            body: lfsBatch(operation),
          });
          // A download is a clone: held, and approved it goes. It is
          // decided again at its release on the same body, so it is not
          // the upload that git_push refuses.
          const download = await startHeldRequest(
            git.gw.origin,
            batch("download"),
            500,
          );
          const [card] = await pendingApprovalsNow(git.gw, cx.ids.apiKey);
          expect(card?.url).toContain("/info/lfs/objects/batch");
          await decideApproval(
            git.gw,
            cx.ids.apiKey,
            card?.id ?? "",
            "approve",
          );
          const answer = await download.response;
          expect(answer.status, answer.body).toBe(200);
          expect(
            git.up
              .take()
              .some((s) => s.path.endsWith("/info/lfs/objects/batch")),
          ).toBe(true);

          // An upload is a push, refused with no card.
          const upload = await throughProxy(git.gw.origin, batch("upload"));
          expect(upload.status).toBe(403);
          await expectNothingPending(git);
          expect(git.up.take()).toEqual([]);
        },
      );
    },
    60_000,
  );

  scenario(
    "two GitHub services: a read approved with one asks again with the other",
    async (cx) => {
      const tools = chooseTools("github", {
        ask: ["git_clone"],
        otherReads: "allow",
        otherWrites: "allow",
      });
      await withGit(
        cx,
        {
          appConnections: [
            GITHUB,
            {
              provider: "github",
              label: "second",
              credentials: { access_token: SECOND_TOKEN },
            },
          ],
          ...tools,
          withApiKey: true,
        },
        async (git) => {
          const first = `${cx.ids.vault}-conn-0`;
          const second = `${cx.ids.vault}-conn-1`;
          // The seed sets the first service's tools: the second's match.
          const write = tools.connectionPermissions;
          if (write === undefined) throw new Error("chooseTools: no tools");
          await savePermissions(
            cx,
            cx.ids.vault,
            { table: "connection", id: second, provider: "github" },
            write,
          );
          await flushVaultCache(git.gw.origin, cx.ids.apiKey);
          const read = (serviceId: string) =>
            decideWhile(
              git,
              git.run(git.work, [...pinned(serviceId), "ls-remote", REMOTE]),
              "approve",
            );

          const withFirst = await read(first);
          expect(withFirst.run.code, withFirst.run.stderr).toBe(0);
          expect(withFirst.held).toHaveLength(1);
          expect(new Set(git.up.take().map((s) => s.auth))).toEqual(
            new Set(["first"]),
          );

          // The first service's approval is not the second's.
          const withSecond = await read(second);
          expect(withSecond.run.code, withSecond.run.stderr).toBe(0);
          expect(withSecond.held).toHaveLength(1);
          expect(new Set(git.up.take().map((s) => s.auth))).toEqual(
            new Set(["second"]),
          );

          // And the first one's still covers it.
          const again = await read(first);
          expect(again.run.code, again.run.stderr).toBe(0);
          expect(again.held).toHaveLength(0);
        },
      );
    },
    120_000,
  );

  scenario(
    "push at ask with clone allowed: one approval, and a denied push fails",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            allow: ["git_clone"],
            ask: ["git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const clone = await decideWhile(
            git,
            git.run(git.work, ["clone", REMOTE, "web"]),
            "approve",
          );
          expect(clone.run.code, clone.run.stderr).toBe(0);
          expect(clone.held).toHaveLength(0);

          const repo = join(git.work, "web");
          commitFile(repo, "one.txt");
          const push = await decideWhile(
            git,
            git.run(repo, ["push", "origin", "HEAD:refs/heads/one"]),
            "approve",
          );
          expect(push.run.code, push.run.stderr).toBe(0);
          expect(push.held).toHaveLength(1);

          // A pack over http.postBuffer makes git probe with `0000` first.
          // The probe is not held, so the push still asks once.
          commitFile(repo, "big.bin", randomBytes(16 * 1024));
          git.up.take();
          const big = await decideWhile(
            git,
            git.run(repo, [
              "-c",
              "http.postBuffer=1024",
              "push",
              "origin",
              "HEAD:refs/heads/big",
            ]),
            "approve",
          );
          expect(big.run.code, big.run.stderr).toBe(0);
          expect(big.held).toHaveLength(1);
          expect(JSON.stringify(big.held[0]?.summary)).toContain("big");
          expect(
            git.up.take().filter((s) => s.path.endsWith("/git-receive-pack"))
              .length,
          ).toBe(2); // the probe, then the pack
          const landed = await git.run(repo, ["ls-remote", "origin", "big"]);
          expect(landed.stdout).toContain("refs/heads/big");

          commitFile(repo, "two.txt");
          git.up.take();
          const denied = await decideWhile(
            git,
            git.run(repo, ["push", "origin", "HEAD:refs/heads/two"]),
            "deny",
          );
          expect(denied.held).toHaveLength(1);
          expect(denied.run.code).not.toBe(0);
          // The refusal comes in git's own protocol, so git prints it.
          expect(denied.run.stderr).toMatch(/^remote: OneCLI: /m);
          expect(denied.run.stderr).toContain("[remote rejected]");
          expect(denied.run.stderr).toContain("refused by OneCLI");
          expect(
            git.up.take().some((s) => s.path.endsWith("/git-receive-pack")),
          ).toBe(false);
        },
      );
    },
    120_000,
  );

  scenario(
    "under a command, a clone stops at once with the link, and goes whole once a person approved the command",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            ask: ["git_clone", "git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const line = `git clone ${REMOTE} web`;
          const clone = (run: number) =>
            git.run(
              git.work,
              ["clone", REMOTE, "web"],
              runWords(runId(run), line),
            );

          // It does not wait for a person: git ends with OneCLI's words.
          const stopped = await clone(1);
          expect(stopped.code).not.toBe(0);
          const words = said(stopped.stderr);
          expect(words).toContain("A person must approve this");
          expect(words).toContain('"Approve the command"');
          expect(words).toMatch(/https?:\/\/\S+\/approve\/\S+/);
          expect(git.up.take()).toEqual([]);

          const [card, ...rest] = await pendingApprovalsNow(
            git.gw,
            cx.ids.apiKey,
          );
          expect(rest).toEqual([]);
          expect(card?.url).toContain("/info/refs");
          const id = card?.id ?? "";

          // Nothing of the call is kept, so only its command is approved.
          const refused = await decideApproval(
            git.gw,
            cx.ids.apiKey,
            id,
            "approve",
          );
          expect(refused).toEqual({
            status: 409,
            body: { error: "command_only" },
          });
          const approved = await decideApproval(
            git.gw,
            cx.ids.apiKey,
            id,
            "approve_command",
          );
          expect(approved.status).toBe(200);
          await expectNothingPending(git);
          expect(git.up.take()).toEqual([]);

          // Run again, the clone goes whole: its discovery and its pack,
          // which git reads with a POST.
          const again = await clone(2);
          expect(again.code, again.stderr).toBe(0);
          await expectNothingPending(git);
          expect(
            git.up.take().some((s) => s.path.endsWith("/git-upload-pack")),
          ).toBe(true);

          // The approval was for a read: a push in a run of that command
          // line would still ask. Here a push says its own line, and asks.
          const repo = join(git.work, "web");
          commitFile(repo, "change.txt");
          const push = await git.run(
            repo,
            ["push", "origin", "HEAD:refs/heads/feature"],
            runWords(runId(3), "git push origin HEAD:refs/heads/feature"),
          );
          expect(push.code).not.toBe(0);
          expect(await pendingApprovalsNow(git.gw, cx.ids.apiKey)).toHaveLength(
            1,
          );
        },
      );
    },
    120_000,
  );

  scenario(
    "under a command, a push stops at once with each ref refused, and goes once a person approved the command",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            allow: ["git_clone"],
            ask: ["git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const cloned = await git.run(git.work, ["clone", REMOTE, "web"]);
          expect(cloned.code, cloned.stderr).toBe(0);
          const repo = join(git.work, "web");
          commitFile(repo, "change.txt");
          git.up.take();

          const line = "git push origin HEAD:refs/heads/feature";
          const push = (run: number) =>
            git.run(
              repo,
              ["push", "origin", "HEAD:refs/heads/feature"],
              runWords(runId(run), line),
            );

          // The words come in git's own protocol, so git prints them, and
          // the pack never reaches the service.
          const stopped = await push(1);
          expect(stopped.code).not.toBe(0);
          expect(said(stopped.stderr)).toContain('"Approve the command"');
          expect(stopped.stderr).toContain("[remote rejected]");
          expect(
            git.up.take().some((s) => s.path.endsWith("/git-receive-pack")),
          ).toBe(false);

          const [card, ...rest] = await pendingApprovalsNow(
            git.gw,
            cx.ids.apiKey,
          );
          expect(rest).toEqual([]);
          expect(card?.url).toContain("/git-receive-pack");
          expect(JSON.stringify(card?.summary)).toContain("feature");
          const approved = await decideApproval(
            git.gw,
            cx.ids.apiKey,
            card?.id ?? "",
            "approve_command",
          );
          expect(approved.status).toBe(200);

          const again = await push(2);
          expect(again.code, again.stderr).toBe(0);
          await expectNothingPending(git);
          const landed = await git.run(repo, [
            "ls-remote",
            "origin",
            "feature",
          ]);
          expect(landed.stdout).toContain("refs/heads/feature");
        },
      );
    },
    120_000,
  );

  scenario(
    "a refusal reaches git as text it prints",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          connectionPermissions: { service: "never", tools: [] },
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          expect(run.stderr).toMatch(/^remote: OneCLI: /m);

          const raw = await throughProxy(git.gw.origin, {
            url: `${REMOTE}/info/refs?service=git-upload-pack`,
            token: cx.ids.sessionToken,
          });
          expect(raw.header("content-type")).toMatch(/^text\/plain/);
          expect(raw.body.split("\n").filter(Boolean)).toSatisfy(
            (lines: string[]) => lines.every((l) => l.startsWith("OneCLI: ")),
          );
        },
      );
    },
    60_000,
  );

  scenario(
    "the gateway's 401 reaches git as a 403 with words, so git never asks for a password",
    async (cx) => {
      await withGit(
        cx,
        {
          // The session lacks the vault's GitHub service, so the call goes
          // with no credential, GitHub answers 401, and the gateway answers
          // in its place with why (its own 401).
          appConnections: [GITHUB],
          lists: "none",
          connectionPermissions: { service: "allow", tools: [] },
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          expect(run.stderr).toMatch(/^remote: OneCLI: /m);
          expect(said(run.stderr)).toContain("does not include it");
          expect(run.stderr).toContain("returned error: 403");
          expect(run.stderr).not.toMatch(/Username|Password/);

          const raw = await throughProxy(git.gw.origin, {
            url: `${REMOTE}/info/refs?service=git-upload-pack`,
            token: cx.ids.sessionToken,
          });
          expect(raw.status).toBe(403);
          expect(raw.header("www-authenticate")).toBeUndefined();
          expect(raw.header("content-type")).toMatch(/^text\/plain/);
          expect(git.up.take().map((s) => s.auth)).not.toContain("first");
        },
      );
    },
    60_000,
  );

  scenario(
    "two GitHub accounts and neither is the owner: git lists them, and a header pins one",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [
            GITHUB,
            {
              provider: "github",
              label: "second",
              credentials: { access_token: SECOND_TOKEN },
            },
          ],
          permitAll: true,
        },
        async (git) => {
          const first = `${cx.ids.vault}-conn-0`;
          const second = `${cx.ids.vault}-conn-1`;
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          expect(run.stderr).toContain(`remote: OneCLI:   ${first}`);
          expect(run.stderr).toContain(`remote: OneCLI:   ${second}`);
          // Scoped to the URL git used: Git LFS's file host is not sent it.
          expect(run.stderr).toContain(
            'git -c http.http://github.com/.extraHeader="x-onecli-service-id: <id>"',
          );
          expect(git.up.take()).toEqual([]);

          const pinned = await git.run(git.work, [
            "-c",
            `http.http://github.com/.extraHeader=x-onecli-service-id: ${second}`,
            "ls-remote",
            REMOTE,
          ]);
          expect(pinned.code, pinned.stderr).toBe(0);
          expect(pinned.stdout).toContain("refs/heads/main");
          expect(new Set(git.up.take().map((s) => s.auth))).toEqual(
            new Set(["second"]),
          );
        },
      );
    },
    60_000,
  );

  scenario(
    "two GitHub accounts: the one whose login owns the repository serves it",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [
            { ...GITHUB, metadata: { username: "someone-else" } },
            {
              provider: "github",
              label: "acme",
              credentials: { access_token: SECOND_TOKEN },
              metadata: { username: "acme" },
            },
          ],
          permitAll: true,
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code, run.stderr).toBe(0);
          expect(new Set(git.up.take().map((s) => s.auth))).toEqual(
            new Set(["second"]),
          );
        },
      );
    },
    60_000,
  );
  scenario(
    "a refused upload-pack POST is one ERR pkt-line git prints",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            ask: ["git_clone", "git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const held = await startHeldRequest(
            git.gw.origin,
            {
              method: "POST",
              url: `${REMOTE}/git-upload-pack`,
              token: cx.ids.sessionToken,
              headers: {
                "content-type": "application/x-git-upload-pack-request",
              },
              body: "0000",
            },
            500,
          );
          const [card] = await pendingApprovalsNow(git.gw, cx.ids.apiKey);
          await decideApproval(git.gw, cx.ids.apiKey, card?.id ?? "", "deny");
          const answer = await held.response;
          expect(answer.status).toBe(200);
          expect(answer.header("content-type")).toBe(
            "application/x-git-upload-pack-result",
          );
          // One pkt-line: four hex digits of length, then the line.
          expect(Number.parseInt(answer.body.slice(0, 4), 16)).toBe(
            Buffer.byteLength(answer.body),
          );
          expect(answer.body.slice(4)).toMatch(/^ERR OneCLI: /);
          expect(git.up.take()).toEqual([]);
        },
      );
    },
    60_000,
  );

  scenario(
    "a credential GitHub rejects asks for a reconnect, never a password",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [
            {
              provider: "github",
              credentials: { access_token: "gho_gitCliRevoked" },
            },
          ],
          connectionPermissions: { service: "allow", tools: [] },
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          expect(run.stderr).toMatch(/^remote: OneCLI: /m);
          expect(run.stderr).toContain("reconnected");
          expect(run.stderr).not.toMatch(/Username|Password/);

          const raw = await throughProxy(git.gw.origin, {
            url: `${REMOTE}/info/refs?service=git-upload-pack`,
            token: cx.ids.sessionToken,
          });
          expect(raw.status).toBe(403);
          expect(raw.header("content-type")).toMatch(/^text\/plain/);
          expect(raw.header("www-authenticate")).toBeUndefined();
        },
      );
    },
    60_000,
  );
  scenario(
    "a custom key GitHub rejects is named for replacing, never a password",
    async (cx) => {
      await withGit(
        cx,
        {
          permitAll: true,
          secrets: [
            {
              hostPattern: "github.com",
              headerName: "authorization",
              valueFormat: "Bearer {value}",
              value: "ghp_gitCliRejectedKey",
              name: "ci key",
            },
          ],
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          expect(said(run.stderr)).toMatch(
            /^The custom key "ci key" needs a new value: the server rejected it/,
          );
          expect(run.stderr).toContain("?service=");
          // Each line fits 80 columns, but for a link.
          for (const line of run.stderr.split("\n")) {
            if (!line.includes("://"))
              expect(line.length).toBeLessThanOrEqual(80);
          }
          expect(run.stderr).not.toMatch(/Username|Password/);
          expect(git.up.take().map((r) => r.auth)).toEqual(["wrong"]);
        },
      );
    },
    60_000,
  );
  scenario(
    "a refusal of two custom keys names neither",
    async (cx) => {
      const key = (name: string, headerName: string) => ({
        hostPattern: "github.com",
        headerName,
        valueFormat: "Bearer {value}",
        value: "ghp_gitCliRejectedKey",
        name,
      });
      await withGit(
        cx,
        {
          permitAll: true,
          secrets: [
            key("ci key", "authorization"),
            key("extra key", "x-api-key"),
          ],
        },
        async (git) => {
          const run = await git.run(git.work, ["ls-remote", REMOTE]);
          expect(run.code).not.toBe(0);
          // Either may be the key GitHub refused, so git gets its own answer.
          expect(said(run.stderr)).toBe("");
          expect(git.up.take().map((r) => r.auth)).toEqual(["wrong"]);
        },
      );
    },
    60_000,
  );
  scenario(
    "a denied large push still gets OneCLI's report, not a reset",
    async (cx) => {
      await withGit(
        cx,
        {
          appConnections: [GITHUB],
          ...chooseTools("github", {
            allow: ["git_clone"],
            ask: ["git_push"],
            otherReads: "allow",
            otherWrites: "allow",
          }),
          withApiKey: true,
        },
        async (git) => {
          const clone = await git.run(git.work, ["clone", REMOTE, "web"]);
          expect(clone.code, clone.stderr).toBe(0);

          // 8 MiB that does not compress: git probes, then streams the
          // pack chunked, far past what the gateway reads to decide.
          const repo = join(git.work, "web");
          commitFile(repo, "big.bin", randomBytes(8 * 1024 * 1024));
          git.up.take();
          const denied = await decideWhile(
            git,
            git.run(repo, ["push", "origin", "HEAD:refs/heads/big"]),
            "deny",
          );
          expect(denied.held).toHaveLength(1);
          expect(denied.run.code).not.toBe(0);
          expect(denied.run.stderr).toMatch(/^remote: OneCLI: /m);
          expect(denied.run.stderr).toContain("[remote rejected]");
          expect(denied.run.stderr).toContain("refused by OneCLI");
          expect(denied.run.stderr).not.toMatch(/curl 5\d/);
          // Only the `0000` probe may have gone on, never the pack.
          expect(
            git.up.take().filter((s) => s.path.endsWith("/git-receive-pack"))
              .length,
          ).toBeLessThanOrEqual(1);
        },
      );
    },
    120_000,
  );
});
