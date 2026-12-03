import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ownStoreSettings,
  profileApplies,
  profileFindings,
  readDevProfile,
} from "./lib/dev-profile.mjs";
import { sharedStoreFrom } from "./lib/gateway-dev.mjs";

// `pnpm dev` runs the start-up checks a gateway build lists in its dev
// profile, a JSON file beside that build's Cargo workspace. The open-source
// build has none, so it runs none.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const PROFILE = join(repoRoot, "apps", "gateway", "private", "dev-profile.json");
const opts = { skip: !existsSync(PROFILE) };

const tmpProfile = (body) => {
  const path = join(mkdtempSync(join(tmpdir(), "dev-profile-")), "p.json");
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
};

test("no profile file: nothing applies and no store settings are read", () => {
  const profile = readDevProfile(join(tmpdir(), "no-such-dev-profile.json"));
  assert.equal(profile, null);
  assert.equal(profileApplies(profile, { ANY: "x" }), false);
  assert.equal(ownStoreSettings(profile), null);
  assert.equal(
    sharedStoreFrom({
      hasPrivate: true,
      env: { OWN_HOST: "localhost" },
      own: ownStoreSettings(profile),
    }),
    null,
  );
});

test("a malformed profile throws instead of dropping its checks", () => {
  assert.throws(() => readDevProfile(tmpProfile({ label: "x" })));
  assert.throws(() => readDevProfile(tmpProfile("{")));
});

test("a profile applies on its setting's value, trimmed and any case", () => {
  const profile = readDevProfile(
    tmpProfile({ when: { name: "MODE", value: "extra" }, label: "MODE=extra" }),
  );
  assert.equal(profileApplies(profile, { MODE: " Extra " }), true);
  assert.equal(profileApplies(profile, { MODE: "other" }), false);
  assert.equal(profileApplies(profile, {}), false);
});

test("findings: missing settings in order, the store last, warnings unless set", () => {
  const profile = {
    when: { name: "MODE", value: "extra" },
    label: "MODE=extra",
    requires: ["A", "B"],
    requiresSharedStore: true,
    warnings: [{ unless: "C", problem: "p", fix: "f" }],
  };
  assert.deepEqual(profileFindings(profile, {}, { storeConfigured: false }), {
    missing: ["A", "B", "SHARED_STORE_URL"],
    warnings: [{ unless: "C", problem: "p", fix: "f" }],
  });
  assert.deepEqual(
    profileFindings(profile, { A: "1", B: "1", C: "1" }, { storeConfigured: true }),
    { missing: [], warnings: [] },
  );
});

test("the private build's profile reads, and its own settings work", opts, () => {
  const profile = readDevProfile(PROFILE);
  const { name, value } = profile.when;
  assert.equal(profileApplies(profile, { [name]: value }), true);
  assert.equal(profileApplies(profile, {}), false);
  // Every required setting is reported while unset, and none once set.
  const all = Object.fromEntries(
    [...profile.requires, ...profile.warnings.map((w) => w.unless)].map(
      (k) => [k, "set"],
    ),
  );
  assert.ok(profile.requires.length > 0);
  assert.deepEqual(
    profileFindings(profile, { [name]: value }, { storeConfigured: true })
      .missing,
    profile.requires,
  );
  assert.deepEqual(
    profileFindings(profile, all, { storeConfigured: true }),
    { missing: [], warnings: [] },
  );
  // Its older store settings still name a store.
  const own = ownStoreSettings(profile);
  assert.ok(own);
  assert.deepEqual(
    sharedStoreFrom({
      hasPrivate: true,
      env: { [own.host]: "localhost", [own.port]: "6380" },
      own,
    }),
    { host: "localhost", port: 6380 },
  );
});
