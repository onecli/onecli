import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// The gateway runs every TLS hop on one rustls provider, aws-lc-rs, installed
// once by `ca::install_crypto_provider`. It offers the hybrid post-quantum
// group X25519MLKEM768. rustls' other provider, ring, is still compiled in
// (reqwest switches it on) and has no post-quantum group, so a TLS config
// built on it is one hop back on classical key exchange, with nothing at
// runtime to say so. This fails on a use of it.
//
// The `ring` crate itself is fine and stays: it does the AES-GCM, HMAC and
// digest work, none of which is key exchange.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GATEWAY = join(ROOT, "apps/gateway");
// The provider's module, written out (`rustls::crypto::ring`) or pulled in
// through a `use` list (`rustls::crypto::{aws_lc_rs, ring}`).
const RING_PROVIDER = /\bcrypto::(?:ring\b|\{[^}]*\bring\b)/;

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "target") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return walk(path);
    return entry.name.endsWith(".rs") ? [path] : [];
  });

test("no gateway source builds TLS on the ring provider", () => {
  const offenders = walk(GATEWAY)
    .filter((file) => RING_PROVIDER.test(readFileSync(file, "utf8")))
    .map((file) => relative(ROOT, file));
  assert.deepEqual(
    offenders,
    [],
    `rustls' ring provider found. Build the config on the process default (ca::install_crypto_provider) instead:\n${offenders.join("\n")}`,
  );
});

test("the check sees the provider, written out or in a use list", () => {
  assert.ok(RING_PROVIDER.test("rustls::crypto::ring::default_provider()"));
  assert.ok(RING_PROVIDER.test("use rustls::crypto::{aws_lc_rs, ring};"));
  assert.ok(!RING_PROVIDER.test("use ring::aead;"));
  assert.ok(
    !RING_PROVIDER.test("ring::digest::digest(&ring::digest::SHA256, x)"),
  );
  assert.ok(
    !RING_PROVIDER.test("rustls::crypto::aws_lc_rs::default_provider()"),
  );
});
