import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The real `git` CLI for the git scenarios, and a stand-in for github.com
 * that serves one repository with `git http-backend`.
 *
 * The gateway reaches the stand-in through its own HTTP_PROXY, so a remote
 * of `http://github.com/acme/web.git` is matched as GitHub, governed and
 * injected by the gateway, and then answered here.
 */

/** Whether `git` can run here. */
export const hasGit = spawnSync("git", ["--version"]).status === 0;

/** How the stand-in saw a request's credential. */
export type SeenAuth = "first" | "second" | "missing" | "wrong";

export interface SeenRequest {
  readonly method: string;
  /** Path and query. */
  readonly path: string;
  readonly auth: SeenAuth;
}

export interface GitHubStandIn {
  /** `http://127.0.0.1:<port>`, for the gateway's HTTP_PROXY. */
  readonly url: string;
  /** An empty folder for the scene to clone into. */
  readonly work: string;
  /** An empty home for git, so no config of this machine applies. */
  readonly home: string;
  /** Every request the stand-in received, oldest first. */
  readonly seen: SeenRequest[];
  /** Empty `seen` and return what it held. */
  take(): SeenRequest[];
  /** Stop, and remove every folder the stand-in made. */
  close(): Promise<void>;
}

/** GitHub's git credential: Basic with the token as the password. */
const basic = (token: string): string =>
  `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/** git's environment for setup: no config of this machine applies (a
 * global `commit.gpgsign`, say), as for the scenes' own git. */
const SETUP_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** Run git and fail the scene when it fails. For setup only. */
const gitOrThrow = (cwd: string, args: string[]): void => {
  const r = spawnSync("git", args, { cwd, env: SETUP_ENV });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  }
};

/** A bare repo `acme/web.git` under `repos` with one commit on main, made
 * in the new folder `work`. */
const seedRepository = (repos: string, work: string): void => {
  const bare = join(repos, "acme", "web.git");
  mkdirSync(bare, { recursive: true });
  gitOrThrow(bare, ["init", "-q", "--bare", "-b", "main"]);
  gitOrThrow(bare, ["config", "http.receivepack", "true"]);
  mkdirSync(work);
  gitOrThrow(work, ["init", "-q", "-b", "main"]);
  writeFileSync(join(work, "README.md"), "hello\n");
  gitOrThrow(work, ["add", "."]);
  gitOrThrow(work, [
    "-c",
    "user.name=seed",
    "-c",
    "user.email=seed@example.com",
    "commit",
    "-qm",
    "init",
  ]);
  gitOrThrow(work, ["push", "-q", bare, "main"]);
};

/** Answer one request with `git http-backend`, as GitHub would. */
const serveWithBackend = (
  root: string,
  req: IncomingMessage,
  url: URL,
  body: Buffer,
  res: ServerResponse,
): void => {
  const cgi = spawn("git", ["http-backend"], {
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.replace(/^\?/, ""),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      CONTENT_LENGTH: String(body.length),
      HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
      GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      REMOTE_USER: "agent",
      REMOTE_ADDR: "127.0.0.1",
    },
  });
  const out: Buffer[] = [];
  cgi.stdout.on("data", (c: Buffer) => out.push(c));
  cgi.on("close", () => {
    const all = Buffer.concat(out);
    const split = all.indexOf("\r\n\r\n");
    if (split < 0) {
      res.writeHead(500).end("http-backend wrote no head");
      return;
    }
    let status = 200;
    const headers: Record<string, string> = {};
    for (const line of all.subarray(0, split).toString().split("\r\n")) {
      const i = line.indexOf(":");
      const name = line.slice(0, i).trim();
      const value = line.slice(i + 1).trim();
      if (name.toLowerCase() === "status") {
        status = Number(value.split(" ")[0]);
      } else if (name !== "") {
        headers[name] = value;
      }
    }
    res.writeHead(status, headers).end(all.subarray(split + 4));
  });
  // git can answer and exit before it reads the body, which breaks this pipe.
  // Its answer is on stdout all the same.
  cgi.stdin.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  cgi.stdin.end(body);
};

/**
 * Start the stand-in. It accepts the two tokens given, as GitHub would
 * accept either account's, and records which one each request carried.
 * Anything else gets GitHub's 401.
 */
export const startGitHubStandIn = async (tokens: {
  first: string;
  second: string;
}): Promise<GitHubStandIn> => {
  const dir = mkdtempSync(join(tmpdir(), "gh-standin-"));
  const root = join(dir, "repos");
  const work = join(dir, "work");
  const home = join(dir, "home");
  seedRepository(root, join(dir, "seed"));
  mkdirSync(work);
  mkdirSync(home);
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://invalid");
      const header = req.headers.authorization;
      const auth: SeenAuth =
        header === basic(tokens.first)
          ? "first"
          : header === basic(tokens.second)
            ? "second"
            : header === undefined
              ? "missing"
              : "wrong";
      seen.push({
        method: req.method ?? "",
        path: url.pathname + url.search,
        auth,
      });
      if (url.hostname !== "github.com") {
        res.writeHead(502).end("not github.com");
        return;
      }
      if (auth === "missing" || auth === "wrong") {
        res
          .writeHead(401, {
            "www-authenticate": 'Basic realm="GitHub"',
            "content-type": "text/plain",
          })
          .end("Invalid username or token.\n");
        return;
      }
      if (url.pathname.includes("/info/lfs/")) {
        // The scenes only ask whether an LFS call got through.
        res
          .writeHead(200, { "content-type": "application/vnd.git-lfs+json" })
          .end('{"objects":[]}');
        return;
      }
      serveWithBackend(root, req, url, Buffer.concat(chunks), res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the stand-in has no port");
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    work,
    home,
    seen,
    take: () => seen.splice(0),
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

export interface GitRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run git with `proxy` as its HTTP proxy, `home` as its (empty) home and
 * no system config, and never a password prompt: a prompt would hang the
 * scene.
 */
export const runGit = (
  cwd: string,
  args: string[],
  proxy: string,
  home: string,
): Promise<GitRun> =>
  new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_AUTHOR_NAME: "agent",
        GIT_AUTHOR_EMAIL: "agent@example.com",
        GIT_COMMITTER_NAME: "agent",
        GIT_COMMITTER_EMAIL: "agent@example.com",
        http_proxy: proxy,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

/** The gateway as git's proxy, with the session's token as the password. */
export const gitProxy = (origin: string, token: string, user = "x"): string =>
  origin.replace("http://", `http://${user}:${encodeURIComponent(token)}@`);

/** Make a commit in `repo` that adds `file`, by default holding its name. */
export const commitFile = (
  repo: string,
  file: string,
  content: string | Buffer = `${file}\n`,
): void => {
  writeFileSync(join(repo, file), content);
  gitOrThrow(repo, ["add", "."]);
  gitOrThrow(repo, [
    "-c",
    "user.name=agent",
    "-c",
    "user.email=agent@example.com",
    "commit",
    "-qm",
    file,
  ]);
};
