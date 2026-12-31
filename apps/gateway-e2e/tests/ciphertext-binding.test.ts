import { createCipheriv, randomBytes } from "node:crypto";

import { describe, expect } from "vitest";

import { secretEncryptionKey } from "../src/env.js";
import { seedWorld } from "../src/fixtures.js";
import type { GatewayHandle } from "../src/gateway.js";
import { newTestIds, type TestIds } from "../src/ids.js";
import { throughMitm } from "../src/mitm.js";
import { scenario, type Cx } from "../src/scenario.js";
import type { StubUpstream } from "../src/upstream.js";

/**
 * A stored value belongs to one row of one organization.
 *
 * Each case seeds values with the API's production encryptor, moves a stored
 * string from one row to another with SQL, the way someone with write access
 * to the database could, and then asks the real gateway binary to use it.
 *
 * The harness runs no API server, so "written through the API" here means
 * sealed by the API's own encryptor (`src/fixtures.ts`), not an HTTP call.
 *
 * Every request here goes to an HTTPS upstream. Over plain `http://` the
 * gateway refuses a request whose credential it had to skip, so a
 * value that does not open would end in a 403 there and the upstream would
 * see nothing. Over HTTPS the request goes on without the value, which is
 * what these cases read: the upstream got the request, and no value on it.
 */

const FIRST = "sk-e2e-binding-first-organization";
const SECOND = "sk-e2e-binding-second-organization";
const HEADER = "x-binding-key";
const OTHER_HEADER = "x-binding-key-two";

const secretId = (ids: TestIds, index: number): string =>
  `${ids.vault}-sec-${String(index)}`;

const storedValue = async (cx: Cx, id: string): Promise<string> => {
  const row = await cx.db.prisma.secret.findUniqueOrThrow({ where: { id } });
  if (row.encryptedValue === null) throw new Error(`${id}: no stored value`);
  return row.encryptedValue;
};

/** Copy one row's stored string over another's, in SQL. */
const copyStoredValue = async (cx: Cx, from: string, to: string) => {
  const changed = await cx.db.prisma.$executeRaw`
    UPDATE secrets
    SET encrypted_value = (SELECT encrypted_value FROM secrets WHERE id = ${from})
    WHERE id = ${to}`;
  expect(changed).toBe(1);
  expect(await storedValue(cx, to)).toBe(await storedValue(cx, from));
};

/**
 * The format from before v2, built here by hand and not with the API's
 * encryptor: `iv:tag:ciphertext`, each standard base64, AES-256-GCM, no
 * owner. An independent statement of the old format, so the gateway reading
 * it is not the API agreeing with itself.
 */
const sealOldFormat = (plaintext: string): string => {
  const key = Buffer.from(secretEncryptionKey(), "base64");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), body]
    .map((part) => part.toString("base64"))
    .join(":");
};

const send = async (
  gw: GatewayHandle,
  upstream: StubUpstream,
  path: string,
  ids: TestIds,
) =>
  throughMitm(gw.origin, {
    authority: upstream.authority,
    path,
    token: ids.sessionToken,
    caPath: gw.caPath,
  });

describe("a stored value is bound to its row and organization", () => {
  scenario(
    "a value copied into another organization's row is not injected there",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      const other = newTestIds();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: FIRST },
        ],
      });
      // A second organization in the same database, with its own session and
      // its own secret on the same host.
      await seedWorld(cx.db.prisma, other, {
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: SECOND },
        ],
      });

      const first = secretId(cx.ids, 0);
      const second = secretId(other, 0);
      expect(await storedValue(cx, first)).toMatch(/^v2\./);
      await copyStoredValue(cx, first, second);

      const gw = await cx.startGateway();

      // The first organization still gets its own value.
      const own = await send(gw, upstream, "/own", cx.ids);
      expect(own.status).toBe(200);
      // The second organization's session reaches the upstream, but without
      // a value: neither the copied one nor its old one.
      const moved = await send(gw, upstream, "/moved", other);
      expect(moved.status).toBe(200);

      const seen = await upstream.waitForRequests(2);
      const ownSeen = seen.find((r) => r.url.startsWith("/own"));
      const movedSeen = seen.find((r) => r.url.startsWith("/moved"));
      expect(ownSeen?.header(HEADER)).toBe(FIRST);
      expect(movedSeen).toBeDefined();
      expect(movedSeen?.header(HEADER)).toBeUndefined();
      expect(JSON.stringify(movedSeen?.headers)).not.toContain(FIRST);
      expect(JSON.stringify(movedSeen?.headers)).not.toContain(SECOND);

      // The refusal is not written out with the value.
      const logs = gw.logs();
      expect(logs).not.toContain(FIRST);
      expect(logs).not.toContain(SECOND);
    },
  );

  scenario(
    "a value copied into another row of the same organization is not injected there",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: FIRST },
          { hostPattern: "127.0.0.1", headerName: OTHER_HEADER, value: SECOND },
        ],
      });
      await copyStoredValue(cx, secretId(cx.ids, 0), secretId(cx.ids, 1));

      const gw = await cx.startGateway();
      const res = await send(gw, upstream, "/same", cx.ids);
      expect(res.status).toBe(200);

      const [seen] = await upstream.waitForRequests(1);
      // One request, two rows: the row the value was sealed for injects,
      // the row it was copied into does not.
      expect(seen?.header(HEADER)).toBe(FIRST);
      expect(seen?.header(OTHER_HEADER)).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(SECOND);
    },
  );

  scenario(
    "a value in the format from before v2 is still injected",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: SECOND },
        ],
      });
      const old = sealOldFormat(FIRST);
      expect(old.split(":")).toHaveLength(3);
      await cx.db.prisma.secret.update({
        where: { id: secretId(cx.ids, 0) },
        data: { encryptedValue: old },
      });

      const gw = await cx.startGateway();
      const res = await send(gw, upstream, "/old", cx.ids);
      expect(res.status).toBe(200);

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header(HEADER)).toBe(FIRST);
    },
  );

  scenario(
    "an old-format value copied the same way is injected: the copy set-up is not what refuses",
    async (cx) => {
      // The control for the first case. The old format names no owner, so
      // the same copy between the same two organizations goes through. That
      // shows the first case is refused by the binding and not by a broken
      // permission, host or session in this file. It is also the gap that stays
      // open for a row until the re-encrypt pass has rewritten it.
      const upstream = await cx.upstreamTls();
      const other = newTestIds();
      await cx.seed({
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: FIRST },
        ],
      });
      await seedWorld(cx.db.prisma, other, {
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: HEADER, value: SECOND },
        ],
      });
      await cx.db.prisma.secret.update({
        where: { id: secretId(cx.ids, 0) },
        data: { encryptedValue: sealOldFormat(FIRST) },
      });
      await copyStoredValue(cx, secretId(cx.ids, 0), secretId(other, 0));

      const gw = await cx.startGateway();
      expect((await send(gw, upstream, "/moved", other)).status).toBe(200);

      const [seen] = await upstream.waitForRequests(1);
      expect(seen?.header(HEADER)).toBe(FIRST);
    },
  );
});
