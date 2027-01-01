// The provisioning pass: everything `pnpm run setup` writes into docker/.env.
//
// Deliberately ignores the shell environment (unlike `pnpm dev`): compose
// interpolates docker/.env on every future `docker compose` invocation, so an
// install must be complete ON DISK — a value living only in the wizard's
// shell would vanish with it.

import { randomBytes } from "node:crypto";

import { describeQuotes, resolveEnv } from "../lib/env-file.mjs";
import { ensureSecrets, SECRET_KEYS } from "../lib/secrets.mjs";
import {
  databaseVolumeExists,
  detectBindHost,
  legacyVolumeSecret,
  pgVolumeName,
} from "./detect.mjs";
import { SetupError } from "./errors.mjs";
import {
  hostForUrl,
  isIPv6Bind,
  LOOPBACK_HOSTS,
  plainHost,
  WILDCARD_HOSTS,
} from "./hosts.mjs";
import {
  probeRootlessFacts,
  rootlessLoopbackWarning,
  rootlessUnboundHint,
} from "./rootless-bind.mjs";
import { log } from "./ui.mjs";

/**
 * The settings setup creates, replaces or prints. Each fits on one line, so
 * when one spans lines, or sits inside another value, a quote was left open:
 * setup would create secrets the file already has, or print them as part of
 * an address.
 */
const ONE_LINE_SETTINGS = [
  ...SECRET_KEYS,
  "POSTGRES_PASSWORD",
  "ONECLI_EXTERNAL_URL",
  "APP_URL",
  "ONECLI_BIND_HOST",
  "ONECLI_AGENT_PROXY_ADDRESS",
  "ONECLI_APP_PORT",
  "ONECLI_API_PORT",
  "ONECLI_GATEWAY_PORT",
  "ONECLI_SETUP_MODE",
];

/** Stop on a quote left open in the file, before anything reads its values. */
export const refuseOpenQuotes = (envFile) => {
  const open = [
    ...envFile.unclosedQuotes(),
    ...envFile.swallowingQuotes(ONE_LINE_SETTINGS),
  ];
  if (!open.length) return;
  throw new SetupError(
    `docker/.env has a quote that is not closed on its own line: ${describeQuotes(open)}. Nothing was changed.`,
    ["Close or remove the quote there, then re-run pnpm run setup"],
  );
};

/**
 * The host agents are given for the gateway, or undefined to keep the
 * compose default (127.0.0.1 and the port) on a loopback or wildcard bind.
 * agent.env and the connect script take host:port with a name or an IPv4
 * address, never an IPv6 literal, so an IPv6 bind gives agents the URL's
 * host name, and refuses when the URL has none.
 */
const agentGatewayHost = (bind, url) => {
  const plain = plainHost(bind);
  if (LOOPBACK_HOSTS.has(plain) || WILDCARD_HOSTS.has(plain)) return undefined;
  if (!isIPv6Bind(bind)) return bind;
  let name;
  try {
    name = new URL(url ?? "").hostname;
  } catch {
    name = undefined;
  }
  if (name && !name.startsWith("[") && !LOOPBACK_HOSTS.has(name)) return name;
  throw new SetupError(
    `--bind=${bind} is an IPv6 address, and agents reach the gateway by a host name or an IPv4 address.`,
    [
      "Re-run with --external-url=http://<a name that resolves to it>:10254",
      "Or set ONECLI_AGENT_PROXY_ADDRESS=<that name>:10255 in docker/.env first",
    ],
  );
};

/**
 * Strict validation for the canonical URL only (the legacy APP_URL alias
 * stays lenient): scheme required, plain origin only, never a wildcard bind
 * address. Returns the problem as a string, or undefined when valid — the
 * shape @clack/prompts' validate wants, reused for the SetupError path.
 */
export const externalUrlProblem = (raw) => {
  const value = raw.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(value))
    return "Write http:// or https:// explicitly (http means ports; https means a proxy in front).";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "Not a valid URL. Use scheme://host[:port].";
  }
  if (url.pathname !== "/" || url.search || url.username)
    return "Use scheme://host[:port] only; subpath serving is unsupported.";
  if (WILDCARD_HOSTS.has(url.hostname))
    return "That is a bind address. Use --bind for where ports publish, and give the address people browse to here.";
  return undefined;
};

/**
 * The addresses the stack will advertise, for the wizard's success note —
 * the same chain the in-container resolver runs: canonical, then the legacy
 * APP_URL alias (which never derives the other origins), else localhost. The
 * bind never makes a URL: the wizard writes a reachable bind into the file as
 * ONECLI_EXTERNAL_URL (provisionEnv), which this then reads.
 */
export const resolveDisplayUrls = (envFile) => {
  const appPort = envFile.get("ONECLI_APP_PORT") ?? "10254";
  const apiPort = envFile.get("ONECLI_API_PORT") ?? "10256";
  const gatewayPort = envFile.get("ONECLI_GATEWAY_PORT") ?? "10255";
  const canonical = envFile.get("ONECLI_EXTERNAL_URL");
  const alias = envFile.get("APP_URL");
  const external = canonical ?? alias ?? `http://localhost:${appPort}`;
  if (!canonical && alias)
    return {
      external,
      api: `http://localhost:${apiPort}`,
      gateway: `http://localhost:${gatewayPort}`,
    };
  if (external.startsWith("https://"))
    return { external, api: external, gateway: `${external}/gw` };
  let host = "localhost";
  try {
    host = new URL(external).hostname;
  } catch {
    /* keep localhost — the display must never crash the wizard */
  }
  return {
    external,
    api: `http://${host}:${apiPort}`,
    gateway: `http://${host}:${gatewayPort}`,
  };
};

export const provisionEnv = async (envFile, opts) => {
  // The shell is deliberately ignored for WRITES (the file must be complete),
  // but compose itself prefers the shell over the env file at runtime — an
  // exported secret would silently shadow what we write here. Say so.
  for (const key of [
    "SECRET_ENCRYPTION_KEY",
    "BETTER_AUTH_SECRET",
    "GATEWAY_INTERNAL_SECRET",
  ])
    if (process.env[key] !== undefined)
      log.warn(
        `${key} is exported in your shell, so docker compose will prefer it over docker/.env. Unset it before running the stack, or the file's value never applies.`,
      );
  // Legacy carry-over BEFORE generation, same order as install.sh: a pre-2.0
  // install's key must win over a fresh one or its secrets go dark.
  if (!envFile.get("SECRET_ENCRYPTION_KEY")) {
    const legacy = legacyVolumeSecret();
    if (legacy) {
      envFile.upsert("SECRET_ENCRYPTION_KEY", legacy, {
        comment:
          "Carried over from the pre-2.0 install's app-data volume so existing secrets stay decryptable.",
      });
      log.step("Adopted SECRET_ENCRYPTION_KEY from the pre-2.0 volume");
    }
  }

  const { generated, replaced } = ensureSecrets(
    envFile,
    resolveEnv(envFile, {}),
    {},
  );
  if (generated.length) log.step(`Generated ${generated.join(", ")}`);
  for (const key of replaced)
    log.warn(
      `Replaced ${key}: the app rejects the existing value at runtime, so it never encrypted anything.`,
    );

  // The bundled database's password. postgres sets it only when it first
  // makes the database, so a database that already exists keeps the old
  // compose default, written down here so the file says what is in use.
  if (!envFile.get("POSTGRES_PASSWORD")) {
    const existing = (opts.databaseExists ?? databaseVolumeExists)(
      pgVolumeName(process.env, envFile.get("COMPOSE_PROJECT_NAME")),
    );
    envFile.upsert(
      "POSTGRES_PASSWORD",
      existing ? "onecli" : randomBytes(24).toString("hex"),
      {
        comment: existing
          ? "The bundled database's password, as it was made. To change it, see Upgrading in docs/self-hosting.md."
          : "The bundled database's password. Set once, when the database is first made.",
      },
    );
    if (existing)
      log.warn(
        "The database was made with the default password. docs/self-hosting.md (Upgrading) says how to change it.",
      );
    else log.step("Generated POSTGRES_PASSWORD");
  }

  const existingBind = envFile.get("ONECLI_BIND_HOST");
  if (!existingBind) {
    // detectedBind lets a test force "nothing found" without reading this
    // machine's docker0. Production never sets it.
    const bind =
      opts.bind ||
      (Object.prototype.hasOwnProperty.call(opts, "detectedBind")
        ? opts.detectedBind
        : detectBindHost());
    if (!bind) {
      const hints = [
        "Re-run with an explicit address: pnpm run setup --bind=<your-ip>",
      ];
      const extra = rootlessUnboundHint(rootlessFacts(opts));
      if (extra) hints.push(extra);
      throw new SetupError(
        "Could not safely determine a bind address for OneCLI.",
        hints,
      );
    }
    envFile.upsert("ONECLI_BIND_HOST", bind, {
      comment:
        "Where published ports bind (listen-only; it never shapes a URL). Never 0.0.0.0 by default.",
    });
  } else if (opts.bind && opts.bind !== existingBind)
    log.warn(
      `--bind=${opts.bind} ignored: docker/.env already sets ONECLI_BIND_HOST=${existingBind}; edit the file to change it.`,
    );

  // ── the canonical public URL ──
  // The record of "where do people open OneCLI": an explicit answer is
  // validated and persisted; a non-loopback bind freezes the address the old
  // compose defaults would have advertised (now written down instead of
  // implied); a loopback install gets a self-documenting stub a later
  // upsert un-comments in place.
  const bind = envFile.get("ONECLI_BIND_HOST");
  const appPort = envFile.get("ONECLI_APP_PORT") ?? "10254";
  if (opts.externalUrl) {
    const stripped = opts.externalUrl.trim().replace(/\/+$/, "");
    const problem = externalUrlProblem(stripped);
    if (problem)
      throw new SetupError(`--external-url=${opts.externalUrl}: ${problem}`, [
        "Re-run with the address people browse to, e.g. --external-url=http://192.168.1.20:10254",
      ]);
    const existingUrl = envFile.get("ONECLI_EXTERNAL_URL");
    if (existingUrl && existingUrl !== stripped)
      log.warn(
        `--external-url=${opts.externalUrl} ignored: docker/.env already sets ONECLI_EXTERNAL_URL=${existingUrl}; edit the file to change it.`,
      );
    else if (!existingUrl)
      envFile.upsert("ONECLI_EXTERNAL_URL", stripped, {
        comment:
          "The URL people open OneCLI at; every other address derives from it (http means ports; https means a proxy in front).",
      });
  } else if (!envFile.get("ONECLI_EXTERNAL_URL") && !envFile.get("APP_URL")) {
    if (bind && !LOOPBACK_HOSTS.has(bind) && !WILDCARD_HOSTS.has(bind)) {
      envFile.upsert(
        "ONECLI_EXTERNAL_URL",
        `http://${hostForUrl(bind)}:${appPort}`,
        {
          comment:
            "Frozen at install from the detected bind address; edit to the address people browse to.",
        },
      );
    } else {
      envFile.hintStub("ONECLI_EXTERNAL_URL", `http://localhost:${appPort}`, {
        comment:
          "The URL people open OneCLI at; every other address derives from it.\nhttp means ports; https means a proxy in front. Uncomment to change:",
      });
    }
  }

  // Where agents reach the gateway. On a bridge or LAN bind, that address
  // answers from the host and from containers on the default bridge alike.
  // A loopback bind keeps the compose default (127.0.0.1 and the port).
  if (
    !envFile.get("ONECLI_AGENT_PROXY_ADDRESS") &&
    !envFile.get("GATEWAY_BASE_URL") &&
    bind
  ) {
    const host = agentGatewayHost(
      bind,
      envFile.get("ONECLI_EXTERNAL_URL") ?? envFile.get("APP_URL"),
    );
    const gatewayPort = envFile.get("ONECLI_GATEWAY_PORT") ?? "10255";
    if (host)
      envFile.upsert("ONECLI_AGENT_PROXY_ADDRESS", `${host}:${gatewayPort}`, {
        comment:
          "Where agents reach the gateway, from this host and from its containers.",
      });
  }

  // Cross-check: a bind and a URL that disagree about reachability are the
  // two silent misconfigurations this refactor exists to catch — name the
  // symptom, not just the mismatch.
  const finalUrl = envFile.get("ONECLI_EXTERNAL_URL") ?? envFile.get("APP_URL");
  if (finalUrl && bind) {
    let urlHost;
    try {
      urlHost = new URL(finalUrl).hostname;
    } catch {
      urlHost = undefined;
    }
    if (urlHost) {
      const urlIsLoopback = LOOPBACK_HOSTS.has(urlHost);
      const bindIsLoopback = LOOPBACK_HOSTS.has(bind);
      if (bindIsLoopback && !urlIsLoopback)
        log.warn(
          `The URL says ${urlHost} but ports publish only on 127.0.0.1, so nobody at ${urlHost} can reach them. Re-run with --bind=${urlHost} (or a proxy in front) if others should connect directly.`,
        );
      else if (!bindIsLoopback && !WILDCARD_HOSTS.has(bind) && urlIsLoopback)
        log.warn(
          `Ports publish on ${bind} but the URL says ${urlHost}, so emails and agent links will point at ${urlHost} and only work on this machine.`,
        );
    }
  }

  // Loopback on rootless Linux is a reachable install for host clients and
  // a silent miss for sibling containers. Say so. The bind value above is
  // already final: this does not replace it with 0.0.0.0.
  if (opts.probeRootless || opts.rootlessFacts) {
    const text = rootlessLoopbackWarning({
      ...rootlessFacts(opts),
      bind,
    });
    if (text) (opts.warnRootless ?? log.warn)(text);
  }
};

// Facts the caller injected, else a live probe when this run asked for one.
// Callers that pass neither (the unit tests) do not touch the machine.
const rootlessFacts = (opts) => {
  if (opts.rootlessFacts) return opts.rootlessFacts;
  if (opts.probeRootless) return probeRootlessFacts();
  return null;
};
