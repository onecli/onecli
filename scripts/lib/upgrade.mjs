// The Node half of the self-host upgrade decisions, kept pure and
// dependency-free so it is testable without @clack/prompts (which
// scripts/setup/ui.mjs pulls in transitively). scripts/install.sh's
// ownership check mirrors it, and scripts/upgrade-parity.test.mjs pins that
// the wizard actually consults it.

import { realpathSync } from "node:fs";

const realOrSelf = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * Who owns the compose project that is currently running.
 *
 * Both front doors drive the project name `onecli`, from different files with
 * different SECRET_ENCRYPTION_KEYs, so "whose install is this?" has to be
 * answered before an upgrade recreates anything. Getting it wrong in either
 * direction is expensive: a false "not ours" blocks the documented upgrade
 * command, and a false "ours" makes every stored credential undecryptable.
 *
 * `configFiles` is the com.docker.compose.project.config_files label, split
 * into paths -- or `null` when the probe could not run, which is NOT the same
 * as an empty list and must never be read as permission.
 *
 * Returns one of:
 *   { ours: true }
 *   { ours: false, kind: "probe-failed" }
 *   { ours: false, kind: "nothing-running" }
 *   { ours: false, kind: "installer" | "checkout", owner }
 */
export const composeProjectOwner = (configFiles, { composeDir, homeDir }) => {
  if (configFiles === null) return { ours: false, kind: "probe-failed" };
  if (!configFiles.length) return { ours: false, kind: "nothing-running" };

  // Every compose file this checkout can legitimately drive the project with.
  // docker-compose.dev.yml deliberately shares `name: onecli` so `pnpm dev`
  // reuses the same postgres volume, so a developer with the dev database up
  // is still the owner -- treating them as a stranger would refuse the upgrade
  // command on every development machine.
  const ours = new Set(
    ["docker-compose.yml", "docker-compose.dev.yml", "docker-compose.build.yml"]
      .map((f) => `${composeDir}/${f}`)
      .map(realOrSelf),
  );
  // Realpath both sides: compose records the path as invoked, while Node
  // resolves symlinks, so a checkout reached through a symlinked path (or
  // macOS /tmp -> /private/tmp) would otherwise fail to recognize itself.
  const resolved = configFiles.map(realOrSelf);
  if (resolved.some((p) => ours.has(p))) return { ours: true };

  const owner = resolved[0];
  // Only an install.sh install can be repaired by re-running install.sh. For
  // any OTHER checkout, that advice is destructive: ~/.onecli/.env would not
  // exist, the installer would mint a fresh SECRET_ENCRYPTION_KEY, and every
  // stored credential would stop decrypting.
  const installerHome = realOrSelf(`${homeDir}/.onecli`);
  const kind = resolved.some((p) => p.startsWith(`${installerHome}/`))
    ? "installer"
    : "checkout";
  return { ours: false, kind, owner };
};
