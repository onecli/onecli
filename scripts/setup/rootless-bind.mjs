// Rootless Podman and Docker have no docker0 bridge. A sibling container
// reaches the host's other interfaces through its gateway address, not the
// host's loopback, so a bind of 127.0.0.1 leaves ports 10254 and 10255
// unreachable from that container. Detection only warns. Nothing here
// rewrites the bind to 0.0.0.0: that would publish the gateway.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";

import { LOOPBACK_HOSTS } from "./hosts.mjs";

export const ROOTLESS_LOOPBACK_WARNING =
  "Warning: ONECLI_BIND_HOST is a loopback address on rootless Linux with no docker0 bridge. A sibling container cannot open loopback on the host, so gateway port 10255, dashboard port 10254 and api port 10256 stay unreachable from it. OneCLI will not change the bind to 0.0.0.0. Keep this bind and start the client with pasta --map-host-loopback, or choose a bind address yourself. See docs/self-hosting.md (Rootless containers).";

export const ROOTLESS_UNBOUND_HINT =
  "Rootless Linux with no docker0 bridge: a loopback bind is unreachable from a sibling container, and OneCLI will not choose 0.0.0.0. See docs/self-hosting.md (Rootless containers).";

/**
 * docker/podman info text that means this engine is rootless.
 * A `rootless: false` line denies rootlessness even when its parenthetical
 * names the tool ("... (rootlesskit was not found)"). `name=rootless` must
 * not match `name=rootlesskit`, and a bare `rootlesskit` counts only when
 * no negation follows it.
 */
export const dockerInfoIsRootless = (text) => {
  const info = String(text ?? "");
  if (/rootless:\s*false/i.test(info)) return false;
  return (
    /name=rootless(?![A-Za-z0-9_])|rootless:\s*true/i.test(info) ||
    /\brootlesskit\b(?!\s*(?:was\s+)?not\s+(?:found|installed))/i.test(info)
  );
};

/** Loopback spellings differ by case (`LOCALHOST`) and by brackets, and
 * every 127.0.0.0/8 address is loopback. */
export const isLoopbackBind = (bind) => {
  if (typeof bind !== "string") return false;
  const host = bind.toLowerCase();
  return LOOPBACK_HOSTS.has(host) || /^127(?:\.\d{1,3}){3}$/.test(host);
};

/**
 * Warning text when `facts` describe a loopback bind on rootless Linux
 * without docker0. Any other shape returns null. `facts.bind` is the
 * address that will be persisted, not a candidate this function edits.
 */
export const rootlessLoopbackWarning = (facts) => {
  if (!rootlessLinux(facts)) return null;
  if (!isLoopbackBind(facts.bind)) return null;
  return ROOTLESS_LOOPBACK_WARNING;
};

/** Hint when no safe bind could be detected on that same host. */
export const rootlessUnboundHint = (facts) =>
  rootlessLinux(facts) ? ROOTLESS_UNBOUND_HINT : null;

const rootlessLinux = (facts) =>
  Boolean(
    facts &&
      facts.platform === "linux" &&
      !facts.wsl &&
      !facts.hasDocker0 &&
      facts.rootless,
  );

const capture = (cmd, args) => {
  try {
    return {
      found: true,
      stdout: execFileSync(cmd, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    };
  } catch (err) {
    if (err?.code === "ENOENT") return { found: false, stdout: "" };
    return { found: true, stdout: String(err.stdout ?? "") };
  }
};

/**
 * Read-only probe. When `docker` is on PATH it decides rootless by itself:
 * a stub or a rootful engine must not fall through to another runtime.
 */
export const probeRootlessFacts = () => {
  const os = platform();
  const wsl = existsSync("/proc/sys/fs/binfmt_misc/WSLInterop");
  let hasDocker0 = false;
  if (os === "linux" && !wsl) {
    const ip = capture("ip", ["-4", "addr", "show", "docker0"]);
    hasDocker0 = /inet \d+\.\d+\.\d+\.\d+\//.test(ip.stdout);
  }
  let rootless = false;
  if (os === "linux" && !wsl && !hasDocker0) {
    const docker = capture("docker", ["info"]);
    if (docker.found) {
      rootless = dockerInfoIsRootless(docker.stdout);
    } else {
      const podman = capture("podman", [
        "info",
        "--format",
        "{{.Host.Security.Rootless}}",
      ]);
      rootless = podman.found && podman.stdout.trim() === "true";
    }
  }
  return { platform: os, wsl, hasDocker0, rootless };
};
