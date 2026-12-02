// Extra start-up checks a gateway build can ask `pnpm dev` to run. A build
// that needs more configuration than the public one ships a small JSON file
// (the "dev profile") beside its Cargo workspace. The launcher reads it as
// data, so the open-source build, which has no such file, runs none of them.
//
// Shape of the file:
//   {
//     "when": { "name": "SETTING", "value": "expected" },
//     "label": "SETTING=expected",
//     "requires": ["NAME", ...],
//     "requiresSharedStore": true,
//     "sharedStoreSettings": { "host": "NAME", "port": "NAME" },
//     "warnings": [{ "unless": "NAME", "problem": "...", "fix": "..." }]
//   }

import { existsSync, readFileSync } from "node:fs";

/** The profile at `path`, or `null` when the file is absent. A malformed
 * file throws: a build that ships checks must not silently lose them. */
export const readDevProfile = (path) => {
  if (!existsSync(path)) return null;
  const profile = JSON.parse(readFileSync(path, "utf8"));
  if (
    typeof profile?.when?.name !== "string" ||
    typeof profile.when.value !== "string" ||
    typeof profile.label !== "string" ||
    !Array.isArray(profile.requires ?? [])
  )
    throw new Error(`${path}: not a dev profile (needs when, label)`);
  return profile;
};

/** Whether `profile` applies to `env`: its setting holds its value, compared
 * trimmed and case-insensitively, as the services read it. */
export const profileApplies = (profile, env) =>
  profile !== null &&
  (env[profile.when.name] ?? "").trim().toLowerCase() ===
    profile.when.value.toLowerCase();

/** The names of the build's own shared store settings, read on any
 * edition (so an existing `.env` keeps working), or `null`. */
export const ownStoreSettings = (profile) =>
  profile?.sharedStoreSettings ?? null;

/** What an applying profile finds wrong with `env`: the missing settings, in
 * the file's order (the shared store last), and the warnings that fire. */
export const profileFindings = (profile, env, { storeConfigured }) => {
  const missing = (profile.requires ?? []).filter((k) => !env[k]);
  if (profile.requiresSharedStore && !storeConfigured)
    missing.push("SHARED_STORE_URL");
  const warnings = (profile.warnings ?? []).filter((w) => !env[w.unless]);
  return { missing, warnings };
};
