// Faithful ports of the gateway's request matchers. The new engine must match
// requests EXACTLY as the gateway does, so these mirror the Rust line-for-line
// — keep them in lockstep with the source noted on each function.

/**
 * Port of `apps/gateway/crates/inject/src/lib.rs::path_matches`. Query strings are
 * stripped first, then five rules in order:
 *   "*" ; mid-path segment glob (a pattern ending in "/" also matches the
 *   slashless path at the same depth) ; "/p/*" (prefix + "/" boundary, also
 *   matches bare "/p") ; "/p*" (raw prefix) ; exact.
 * Both ports are pinned to one corpus: `path-match-cases.json`.
 */
export const pathMatches = (requestPath: string, pattern: string): boolean => {
  const path = requestPath.split("?")[0] ?? requestPath;
  if (pattern === "*") return true;
  if (hasMidPathWildcard(pattern)) return segmentWildcardMatches(path, pattern);
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -2);
    return (
      path === prefix ||
      (path.startsWith(prefix) && path[prefix.length] === "/")
    );
  }
  if (pattern.endsWith("*")) {
    return path.startsWith(pattern.slice(0, -1));
  }
  return path === pattern;
};

/**
 * Port of `inject/src/lib.rs::path_matches_loosely`: `pathMatches`, also for the
 * other spellings some services take as the same path (letter case, a repeated,
 * trailing or encoded slash, an escape inside an escape, a space at the end, an
 * extension, a parameter). For rules that restrict only.
 */
export const pathMatchesLoosely = (
  requestPath: string,
  pattern: string,
): boolean => {
  if (pathMatches(requestPath, pattern)) return true;
  const path = readLeniently(requestPath.split("?")[0] ?? requestPath);
  const read = readLeniently(pattern);
  return (
    matchesFolded(path, read) ||
    matchesFolded(path.replaceAll("%2f", "/"), read.replaceAll("%2f", "/"))
  );
};

const matchesFolded = (requestPath: string, rawPattern: string): boolean => {
  const path = bareSegments(requestPath);
  const folded = bareSegments(rawPattern);
  // A pattern with a wildcard gives its trailing slash a meaning (it pins the
  // depth), and matches without it already.
  const pattern = folded.includes("*") ? folded : withoutTail(folded);
  const whole = withoutTail(path);
  const stem = withoutExtension(whole);
  return (
    pathMatches(path, pattern) ||
    pathMatches(whole, pattern) ||
    (stem !== null && pathMatches(stem, pattern))
  );
};

/**
 * Port of `inject/src/settled_path.rs::read_leniently`: every ASCII escape
 * decoded however deep it is nested (control characters dropped), in lower
 * case. An encoded slash or backslash becomes `%2f`; `%2a` and `%3f` stay.
 */
const readLeniently = (path: string): string => {
  const read = decodeEscapes(path, (char) => !"/\\*?".includes(char));
  return asciiLower(read).replaceAll("%5c", "%2f");
};

/**
 * Port of `inject/src/settled_path.rs::settled`, for a stored path pattern: the
 * gateway settles a pattern when it loads it, so what the API says of a rule
 * must read the pattern the same way. One known difference: this parser writes
 * `^` as `%5E` and the gateway's keeps it. No tool's path has one.
 */
export const settledPath = (path: string): string => {
  if (!path.startsWith("/")) return path;
  const at = path.indexOf("?");
  const end = at === -1 ? path.length : at;
  const plain = decodeEscapes(path.slice(0, end), (char) =>
    /[A-Za-z0-9._~-]/.test(char),
  );
  // The host is a stand-in: only the path is read back.
  return new URL(`http://h${plain}`).pathname + path.slice(end);
};

/**
 * Decode the escapes of the ASCII characters `plain` takes, however deep they
 * are nested, and drop the ones of control characters among them.
 */
const decodeEscapes = (
  path: string,
  plain: (char: string) => boolean,
): string => {
  let read = path;
  for (let before = ""; before !== read; ) {
    before = read;
    read = read.replace(/%([0-7][0-9a-f])/gi, (escape, hex: string) => {
      const code = parseInt(hex, 16);
      const char = String.fromCharCode(code);
      if (!plain(char)) return escape;
      return code < 0x20 || code === 0x7f ? "" : char;
    });
  }
  return read;
};

/** Every run of slashes as one, and no parameters (`;v=1`) on a segment. */
const bareSegments = (path: string): string =>
  path.replace(/;[^/]*/g, "").replace(/\/{2,}/g, "/");

/** Without the slash or spaces at its end (`+` is a space to some). */
const withoutTail = (path: string): string => {
  let end = path.length;
  // The first character is the slash every path starts with.
  while (end > 1 && "/ +".includes(path.charAt(end - 1))) end -= 1;
  return path.slice(0, end);
};

/** Without the extension of its last segment, or null when it has none. */
const withoutExtension = (path: string): string | null => {
  const dot = path.lastIndexOf(".");
  const inLastSegment = dot > path.lastIndexOf("/") + 1;
  return inLastSegment ? path.slice(0, dot) : null;
};

// `pattern[..len-1].contains('*')` — a `*` anywhere except the last char.
const hasMidPathWildcard = (pattern: string): boolean =>
  pattern.length > 1 && pattern.slice(0, -1).includes("*");

/**
 * Port of `segment_wildcard_matches`. Each `*` matches within one segment
 * (never crossing `/`), except a trailing standalone `*` which matches 1+
 * remaining segments. A pattern ending in `/` also matches the same path
 * without that trailing slash, at the SAME depth (`/sobjects/*\/` matches
 * `/sobjects/Contact`, never `/sobjects/Contact/003xx`).
 */
const segmentWildcardMatches = (path: string, pattern: string): boolean => {
  const pathSegs = path.split("/");
  const patSegs = pattern.split("/");

  // Slash-optional: see the Rust doc. Match as if the empty last segment were
  // there; the depth check below stays exact.
  if (
    patSegs.length > 1 &&
    patSegs[patSegs.length - 1] === "" &&
    pathSegs[pathSegs.length - 1] !== "" &&
    pathSegs.length + 1 === patSegs.length
  ) {
    pathSegs.push("");
  }

  const trailingWild = patSegs[patSegs.length - 1] === "*";
  const fixedPats = trailingWild ? patSegs.slice(0, -1) : patSegs;

  if (trailingWild) {
    if (pathSegs.length < fixedPats.length + 1) return false;
  } else if (pathSegs.length !== patSegs.length) {
    return false;
  }

  for (let i = 0; i < fixedPats.length; i++) {
    if (!segmentMatches(pathSegs[i] ?? "", fixedPats[i] ?? "")) return false;
  }
  return true;
};

// Port of `segment_matches`: a `*` inside a segment is `prefix*suffix`.
const segmentMatches = (segment: string, pattern: string): boolean => {
  const pos = pattern.indexOf("*");
  if (pos === -1) return segment === pattern;
  const prefix = pattern.slice(0, pos);
  const suffix = pattern.slice(pos + 1);
  return (
    segment.startsWith(prefix) &&
    segment.endsWith(suffix) &&
    segment.length >= prefix.length + suffix.length
  );
};

/**
 * ASCII-only case folding, matching Rust's `to_ascii_lowercase` /
 * `to_ascii_uppercase` / `eq_ignore_ascii_case`. JS `toLowerCase()` folds the
 * full Unicode range (İ→i̇, K→k), which would diverge from the gateway on a
 * non-ASCII host or condition value; these fold only `A-Z`/`a-z`.
 */
export const asciiLower = (s: string): string =>
  s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
export const asciiUpper = (s: string): string =>
  s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));

/**
 * Port of `apps/gateway/crates/proxy/src/connect.rs::host_matches`: exact case-insensitive,
 * or a single `*` split into prefix/suffix with a length guard forcing `*` to
 * cover ≥1 char (so `*.example.com` excludes the apex).
 */
export const hostMatches = (requestHost: string, pattern: string): boolean => {
  // TWO REGIMES, split on wildcard count — mirrors `host_matches` in
  // `apps/gateway/crates/common/src/util.rs`.
  //
  // 0 or 1 `*` takes the original path below, byte for byte. That is
  // deliberate: the single-`*` form is a prefix/suffix split that spans label
  // boundaries, so `*.example.com` matches `a.b.example.com`. Live secrets rely
  // on that reach; narrowing it would silently stop injecting credentials that
  // work today.
  //
  // 2+ `*` cannot be expressed that way at all — the split treats everything
  // after the first `*` as literal, so such a pattern matches NOTHING. Those
  // get the label-bounded matcher instead.
  if (countChar(pattern, "*") >= 2) {
    return multiWildcardMatches(requestHost, pattern);
  }
  const star = pattern.indexOf("*");
  if (star === -1) {
    return asciiLower(requestHost) === asciiLower(pattern);
  }
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  return (
    requestHost.length >= prefix.length + suffix.length &&
    asciiLower(requestHost.slice(0, prefix.length)) === asciiLower(prefix) &&
    asciiLower(requestHost.slice(requestHost.length - suffix.length)) ===
      asciiLower(suffix)
  );
};

const countChar = (value: string, ch: string): number => {
  let n = 0;
  for (const c of value) if (c === ch) n += 1;
  return n;
};

/**
 * Port of `multi_wildcard_matches`: label-bounded matching for a pattern
 * carrying 2+ wildcards, e.g. `*.s3.*.amazonaws.com` (a virtual-hosted S3
 * bucket in any region) — a shape needing two independent blanks that no
 * single-`*` pattern can express without swallowing sibling services.
 *
 * Every rule fails CLOSED, because a host pattern decides where a credential is
 * injected: label counts must be equal (a `*` is exactly ONE label, so the
 * pattern stays anchored to a fixed depth), every `*` consumes at least one
 * character, empty labels never match, and at most one `*` per label.
 *
 * The trailing-label question (`*.notion.*`, which would span every TLD
 * including attacker-registrable ones) is settled earlier, at write time, by
 * `hostPatternSchema`. This matcher stays mechanical so both ports compare
 * literally.
 */
const multiWildcardMatches = (
  requestHost: string,
  pattern: string,
): boolean => {
  const hostLabels = requestHost.split(".");
  const patternLabels = pattern.split(".");
  if (hostLabels.length !== patternLabels.length) return false;
  return hostLabels.every((hostLabel, i) =>
    labelMatches(hostLabel, patternLabels[i] ?? ""),
  );
};

/** One host label against one pattern label: literal, or a single `*` standing
 * in for 1+ characters within THIS label only. */
const labelMatches = (hostLabel: string, patternLabel: string): boolean => {
  if (hostLabel.length === 0) return false;
  const star = patternLabel.indexOf("*");
  if (star === -1) return asciiLower(hostLabel) === asciiLower(patternLabel);
  const prefix = patternLabel.slice(0, star);
  const suffix = patternLabel.slice(star + 1);
  // A second `*` in the same label buys nothing and only widens — refuse.
  if (suffix.includes("*")) return false;
  return (
    // `>` (not `>=`) forces the `*` to consume at least one character.
    hostLabel.length > prefix.length + suffix.length &&
    asciiLower(hostLabel.slice(0, prefix.length)) === asciiLower(prefix) &&
    asciiLower(hostLabel.slice(hostLabel.length - suffix.length)) ===
      asciiLower(suffix)
  );
};

/** Port of `apps/gateway/crates/policy/src/lib.rs::is_llm_host` (deny-default bypass). */
export const isLlmHost = (host: string): boolean => {
  const h = host.split(":")[0] ?? host;
  return (
    isDomainOrSubdomain(h, "anthropic.com") ||
    isDomainOrSubdomain(h, "openai.com") ||
    isDomainOrSubdomain(h, "chatgpt.com") ||
    isDomainOrSubdomain(h, "deepseek.com") ||
    isDomainOrSubdomain(h, "groq.com") ||
    isDomainOrSubdomain(h, "openrouter.ai") ||
    isDomainOrSubdomain(h, "moonshot.cn") ||
    isDomainOrSubdomain(h, "generativelanguage.googleapis.com")
  );
};

const isDomainOrSubdomain = (host: string, domain: string): boolean =>
  asciiLower(host) === asciiLower(domain) ||
  (host.length > domain.length &&
    host[host.length - domain.length - 1] === "." &&
    asciiLower(host.slice(host.length - domain.length)) === asciiLower(domain));
