import { SECRET_ENCRYPTION_FORMAT } from "./env";

/**
 * Which format NEW stored values are written in. Readers accept every
 * format always, whatever this says.
 *
 * - `v2` (the default, also when unset or blank): `v2.<key id>.<body>`,
 *   bound to its owner. A build from before v2 cannot read it.
 * - `v1`: the format from before v2 (3 parts with a local key, 4 parts with
 *   an envelope backend), which opens for any owner. For a deploy that must
 *   keep an older build able to read what this one writes.
 *
 * The gateway reads the same setting by the same rule
 * (`apps/gateway/crates/crypto`, `WriteFormat::parse`). Set both the same:
 * each writes stored values, and each must be readable by the other.
 */
export const WRITE_FORMAT_SETTING = "SECRET_ENCRYPTION_FORMAT";

export type WriteFormat = "v2" | "v1";

/**
 * Parse the setting. Anything but `v2`, `v1` or nothing is refused: a typo
 * must never pick a format silently. The message names the setting and the
 * two values, never what was set (it could be a pasted secret).
 */
export const parseWriteFormat = (raw: string | undefined): WriteFormat => {
  const value = (raw ?? "").trim();
  if (value === "" || value === "v2") return "v2";
  if (value === "v1") return "v1";
  throw new Error(
    `${WRITE_FORMAT_SETTING} must be "v2" or "v1". ` +
      `"v2" (the default) writes new stored values in the current format. ` +
      `"v1" writes the older format, for a deploy that still runs a build ` +
      `from before v2. Unset it to use the default.`,
  );
};

let cached: WriteFormat | undefined;

/**
 * The format this process writes. Read once (the setting is fixed at module
 * load). A bad value throws on every call, so nothing is ever sealed under
 * a guessed format.
 */
export const writeFormat = (): WriteFormat =>
  (cached ??= parseWriteFormat(SECRET_ENCRYPTION_FORMAT));

/** The start check: refuse to run with a bad setting. */
export const assertWriteFormat = (): void => {
  writeFormat();
};
