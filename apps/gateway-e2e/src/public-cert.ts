import { type ExecFileSyncOptions, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A certificate for the gateway's own public name, as a public CA would
 * issue it: a throwaway CA and a leaf it signs. The test trusts the CA the
 * way a client trusts a public one, by default and nothing else.
 *
 * Made with `openssl`, as the TLS stub's is (src/upstream.ts): present on
 * macOS and the CI runner, no new dependency.
 */
export interface PublicPair {
  /** The name the leaf is for. */
  readonly name: string;
  readonly dir: string;
  readonly caPath: string;
  readonly certPath: string;
  readonly keyPath: string;
  /** Issue a new leaf for the same name into the same files (a renewal). */
  renew(): void;
  /** The leaf's serial number, as openssl prints it. */
  serial(): string;
}

const quiet: ExecFileSyncOptions = { stdio: "ignore" };

/** A P-256 key on its named curve, as PKCS#8. `req -newkey ec` on LibreSSL
 *  writes the curve's parameters out in full, which few TLS stacks take. */
const newKey = (path: string): void => {
  const ec = `${path}.ec`;
  execFileSync(
    "openssl",
    ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", ec],
    quiet,
  );
  execFileSync(
    "openssl",
    ["pkcs8", "-topk8", "-nocrypt", "-in", ec, "-out", path],
    quiet,
  );
};

export const makePublicPair = (name = "gateway.e2e.test"): PublicPair => {
  const dir = mkdtempSync(join(tmpdir(), "onecli-e2e-public-"));
  const caKey = join(dir, "ca.key");
  const caPath = join(dir, "ca.pem");
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  newKey(caKey);
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-new",
      "-sha256",
      "-key",
      caKey,
      "-out",
      caPath,
      "-days",
      "1",
      "-subj",
      "/CN=OneCLI e2e public CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign",
    ],
    quiet,
  );
  const issue = (): void => {
    const csr = join(dir, "leaf.csr");
    const ext = join(dir, "leaf.ext");
    newKey(keyPath);
    execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-sha256",
        "-key",
        keyPath,
        "-out",
        csr,
        "-subj",
        `/CN=${name}`,
      ],
      quiet,
    );
    writeFileSync(
      ext,
      `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`,
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-sha256",
        "-in",
        csr,
        "-CA",
        caPath,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-out",
        certPath,
        "-days",
        "1",
        "-extfile",
        ext,
      ],
      quiet,
    );
  };
  issue();
  return {
    name,
    dir,
    caPath,
    certPath,
    keyPath,
    renew: issue,
    serial: () =>
      execFileSync("openssl", ["x509", "-noout", "-serial", "-in", certPath])
        .toString()
        .trim(),
  };
};

/** The two settings that turn the TLS hop on, for `startGateway`'s env. */
export const tlsEnv = (pair: PublicPair): Record<string, string> => ({
  GATEWAY_TLS_CERT_FILE: pair.certPath,
  GATEWAY_TLS_KEY_FILE: pair.keyPath,
});

/** The leaf's PEM, for a client that takes the CA as text. */
export const caPem = (pair: PublicPair): string =>
  readFileSync(pair.caPath, "utf8");
