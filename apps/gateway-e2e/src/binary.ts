import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Locating the gateway binary.
 *
 * `CARGO_BIN_EXE_*` is only set for test targets inside the package that
 * declares the binary, so it is unavailable to us and we resolve by path.
 *
 * Which binary is the test's target (`gatewayTarget`): the public one, or the
 * one the private workspace builds. Each vitest project sets it.
 *
 * A binary that cannot be found is never a skip. It means the suite is wired
 * wrong, and silently passing would defeat the point of having it.
 */

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The binary a test starts: the public gateway, or the private build. */
export type GatewayTarget = "public" | "private";

/** The target this vitest project runs (`GATEWAY_E2E_TARGET`, set per
 * project in vitest.config.ts; the public binary when unset). */
export const gatewayTarget = (): GatewayTarget =>
  process.env.GATEWAY_E2E_TARGET === "private" ? "private" : "public";

const TARGETS: Readonly<
  Record<GatewayTarget, { bin: string; override: string; build: string }>
> = {
  public: {
    bin: "onecli-gateway",
    override: "GATEWAY_E2E_BIN",
    build:
      "cargo build --manifest-path apps/gateway/Cargo.toml --bin onecli-gateway",
  },
  private: {
    bin: "onecli-gateway-cloud",
    override: "GATEWAY_E2E_PRIVATE_BIN",
    build:
      "cargo build --manifest-path apps/gateway/private/Cargo.toml --bin onecli-gateway-cloud --target-dir apps/gateway/target",
  },
};

const candidates = (
  target: GatewayTarget,
): ReadonlyArray<readonly [string, string]> => {
  const { bin, override } = TARGETS[target];
  const fromEnv = process.env[override];
  const found: Array<readonly [string, string]> = [];
  if (fromEnv !== undefined && fromEnv !== "") {
    found.push([`$${override}`, fromEnv]);
  }
  for (const profile of ["debug", "release"]) {
    found.push([
      `../gateway/target/${profile}`,
      join(packageDir, "..", "gateway", "target", profile, bin),
    ]);
  }
  return found;
};

const cached = new Map<GatewayTarget, string>();

export const gatewayBinary = (target = gatewayTarget()): string => {
  const hit = cached.get(target);
  if (hit !== undefined) return hit;

  const tried = candidates(target);
  for (const [, path] of tried) {
    if (existsSync(path)) {
      cached.set(target, path);
      return path;
    }
  }

  const { bin, override, build } = TARGETS[target];
  const listing = tried
    .map(([label, path], i) => `  ${i + 1}. ${label} → ${path}`)
    .join("\n");
  throw new Error(
    `cannot find the ${bin} binary. Tried:\n${listing}\n\n` +
      `Build it first:\n  ${build}\n` +
      `or set ${override} to an existing binary.`,
  );
};

/**
 * Guard that the intended edition actually reached the child process.
 *
 * The binary is edition-less; the runtime env decides. If the spawn env lost
 * the variable the gateway would silently run as the other edition — different
 * workspace resolution, different key rechecks — and the failures would look
 * like anything but the real cause, so assert the boot line reports what the
 * test meant to start (the suite default is Onprem).
 */
export const assertEdition = (
  bootLine: Readonly<Record<string, unknown>>,
  expected: "Cloud" | "Onprem",
): void => {
  const edition = bootLine["edition"];
  if (edition !== expected) {
    throw new Error(
      `the gateway booted as edition ${String(edition)}, not ${expected} — ` +
        `the edition setting did not reach the child process (check the spawn env).`,
    );
  }
};
