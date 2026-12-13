import { randomBytes } from "node:crypto";

import { scopeChangeSuite } from "../testing/ciphertext-scope-change-suite";

// The local key backend: the one every self-hosted install uses.
scopeChangeSuite("local key", "csc-local-", async () => {
  process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
  const { cryptoService } = await import("./crypto");
  // `l` and 8 hex characters: a key id of the local backend.
  return { crypto: cryptoService, sealedAs: /^v2\.l[0-9a-f]{8}\./ };
});
