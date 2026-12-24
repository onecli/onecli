import { createHash, X509Certificate } from "crypto";
import { existsSync, readFileSync } from "fs";
import { GATEWAY_CA_CERT, GATEWAY_CA_PEM_FILE, HOME } from "./env";
import { buildCapability } from "./build-capabilities";
import { logger } from "./logger";

const CA_PEM_FILE_DOCKER = "/app/data/gateway/ca.pem";
const CA_PEM_FILE_LOCAL = `${HOME}/.onecli/gateway/ca.pem`;

const CERTIFICATE =
  /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

const getCaPemFilePath = (): string => {
  if (GATEWAY_CA_PEM_FILE) return GATEWAY_CA_PEM_FILE;
  return existsSync("/app/data") ? CA_PEM_FILE_DOCKER : CA_PEM_FILE_LOCAL;
};

/** The gateway's own certificate list, as this deployment keeps it. */
const readCaList = (): string => {
  if (GATEWAY_CA_CERT.trim()) return GATEWAY_CA_CERT;
  if (!GATEWAY_CA_PEM_FILE && !buildCapability("caFromHomeDir")) return "";
  try {
    return readFileSync(getCaPemFilePath(), "utf-8");
  } catch {
    return "";
  }
};

export interface PublishedCa {
  /** What an agent trusts, PEM, one certificate after the other. */
  pem: string;
  /** Names the list: `sha256:` and the hash of its certificates, in order. */
  fingerprint: string;
}

/**
 * The certificates agents are given to trust: every self-signed one of the
 * gateway's list. During a change of the CA the list holds two of those, and
 * may start with a bridge (the new CA's key signed by the old CA), which the
 * gateway sends itself and nobody trusts by its own (`ca::rotation` in the
 * gateway). Every CA of a gateway has the same name, so only its signature
 * tells a self-signed certificate from a bridge.
 *
 * Null when there is none, or when the list cannot be read as certificates.
 */
export const loadPublishedCa = (): PublishedCa | null => {
  try {
    const roots = (readCaList().match(CERTIFICATE) ?? [])
      .map((pem) => new X509Certificate(pem))
      .filter((cert) => cert.verify(cert.publicKey));
    if (roots.length === 0) return null;
    const hash = createHash("sha256");
    for (const cert of roots) hash.update(cert.raw);
    return {
      pem: roots.map((cert) => cert.toString()).join(""),
      fingerprint: `sha256:${hash.digest("hex")}`,
    };
  } catch (err) {
    logger.error({ err }, "the gateway's certificates cannot be read");
    return null;
  }
};
