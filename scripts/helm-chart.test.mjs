// The Helm chart (charts/onecli), pinned to the code it wires. Helm's own
// lint + a kubeconform pass run in CI (`helm-chart` job); this file holds the
// cross-repo invariants no YAML tool can see:
//
//   - the chart's route table carries exactly the dashboard's /auth pages
//     (apps/web/src/proxy.ts WEB_AUTH_PAGES) and the api's paths
//     (packages/api/src/lib/api-surface.ts)
//   - the api's agent proxy address is the gateway Service
//   - every image the chart pulls is one publish.yml builds
//   - the chart ships no Docker socket, hostPath, or privileged anything
//   - every env compose hands a service the chart also runs is wired by the
//     chart or on a commented allowlist of intentional differences
//   - every application-Secret key a template reads is one the generator
//     mints, in the same shape scripts/lib/secrets.mjs mints for compose
//
// Renders with the helm binary when one is on PATH (CI, most dev machines);
// the source-level pins run regardless.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readApiPaths } from "./lib/api-surface.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const CHART = join(REPO, "charts/onecli");
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

const templates = Object.fromEntries(
  readdirSync(join(CHART, "templates"))
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".tpl"))
    .map((f) => [f, readFileSync(join(CHART, "templates", f), "utf8")]),
);
const allTemplates = Object.values(templates).join("\n");

// ── pins against the web proxy ────────────────────────────────────────────

test("the route table carries exactly the dashboard's /auth pages", () => {
  const proxy = read("apps/web/src/proxy.ts");
  const list = proxy.match(/export const WEB_AUTH_PAGES = \[([\s\S]*?)\];/);
  assert.ok(list, "WEB_AUTH_PAGES not found in proxy.ts");
  const pages = [...list[1].matchAll(/"(\/auth\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(pages.length >= 5);

  const routes = templates["_routes.tpl"];
  const block = routes.match(
    /define "onecli\.routes\.webAuthPages" -}}\n([\s\S]*?)\{\{- end -}}/,
  );
  assert.ok(block, "_routes.tpl lost onecli.routes.webAuthPages");
  const chartPages = [...block[1].matchAll(/^- (\/auth\/\S+)$/gm)].map(
    (m) => m[1],
  );
  assert.deepEqual(
    chartPages.sort(),
    pages.sort(),
    "charts/onecli/templates/_routes.tpl must list the same /auth pages as apps/web/src/proxy.ts WEB_AUTH_PAGES",
  );
});

// Every path the api-server serves at its root (scripts/lib/api-surface.mjs).
// Same reading as self-hosting-docs.test.mjs.
const API_PATHS = readApiPaths(REPO);

// The paths of one `- /path` list block in _routes.tpl.
const chartPaths = (routesTpl, name) => {
  const block = routesTpl.match(
    new RegExp(
      `define "onecli\\.routes\\.${name}" -}}\\n([\\s\\S]*?)\\{\\{- end -}}`,
    ),
  );
  assert.ok(block, `_routes.tpl lost its onecli.routes.${name} block`);
  return [...block[1].matchAll(/^- (\S+)$/gm)].map((m) => m[1]).sort();
};
const chartApiPrefixes = (routesTpl) => chartPaths(routesTpl, "apiPrefixes");

test("the route table sends every api-server mount to the api", () => {
  for (const expected of ["/auth", "/v2", "/mcp"])
    assert.ok(
      API_PATHS.prefixes.includes(expected),
      `expected ${expected} among the api's prefixes`,
    );
  assert.deepEqual(
    chartApiPrefixes(templates["_routes.tpl"]),
    API_PATHS.prefixes,
  );
});

test("positive control: a chart without /v2 fails the route check", () => {
  const without = templates["_routes.tpl"].replace(/^- \/v2\n/m, "");
  assert.notEqual(without, templates["_routes.tpl"]);
  assert.notDeepEqual(chartApiPrefixes(without), API_PATHS.prefixes);
});

test("the route table sends the api's single paths to the api", () => {
  for (const expected of [
    "/auth.md",
    "/.well-known/oauth-authorization-server",
  ])
    assert.ok(API_PATHS.exactPaths.includes(expected), `expected ${expected}`);
  assert.deepEqual(
    chartPaths(templates["_routes.tpl"], "apiExactPaths"),
    API_PATHS.exactPaths,
  );
  for (const file of ["ingress.yaml", "httproute.yaml"])
    assert.match(
      templates[file],
      /include "onecli\.routes\.apiExactPaths"/,
      `${file} does not route the api's single paths`,
    );
});

test("agents are told to dial the gateway Service", () => {
  assert.match(
    templates["api.yaml"],
    /ONECLI_AGENT_PROXY_ADDRESS\n\s+value: \{\{ include "onecli\.agentProxyAddress" \. \| quote \}\}/,
  );
  assert.match(
    templates["_helpers.tpl"],
    /define "onecli\.agentProxyAddress" -}}\n\{\{ include "onecli\.component" \(dict "root" \. "component" "gateway"\) \}\}:10255/,
  );
});

test("agents' scheme and TLS address are settings, http by default", () => {
  assert.match(
    templates["api.yaml"],
    /ONECLI_AGENT_PROXY_SCHEME\n\s+value: \{\{ \.Values\.agentProxy\.scheme \| default "http" \| quote \}\}/,
  );
  assert.match(
    templates["api.yaml"],
    /\{\{- with \.Values\.agentProxy\.tlsAddress \}\}\n\s+- name: ONECLI_AGENT_PROXY_TLS_ADDRESS/,
  );
  const values = read("charts/onecli/values.yaml");
  assert.match(
    values,
    /^agentProxy:\n(?:  #.*\n)*  scheme: http\n(?:  #.*\n)*  tlsAddress: ""\n/m,
  );
});

test("every OneCLI image the chart pulls is one publish.yml builds", () => {
  const publish = read(".github/workflows/publish.yml");
  const built = publish
    .match(/service: \[([^\]]+)\]/)[1]
    .split(",")
    .map((s) => s.trim());
  const pulled = [
    ...allTemplates.matchAll(
      /"onecli\.image" \(dict "root" [.$] "service" "([a-z-]+)"\)/g,
    ),
  ].map((m) => m[1]);
  assert.ok(pulled.length >= 4);
  for (const service of new Set(pulled)) {
    assert.ok(
      built.includes(service),
      `the chart pulls onecli-${service} but publish.yml does not build it`,
    );
  }
});

test("no Docker socket, hostPath, privileged mode, or host namespaces anywhere in the chart", () => {
  for (const [file, body] of Object.entries(templates)) {
    for (const forbidden of [
      "docker.sock",
      "hostPath",
      "privileged: true",
      "hostNetwork",
      "hostPID",
      "hostIPC",
    ]) {
      assert.ok(!body.includes(forbidden), `${file} contains ${forbidden}`);
    }
  }
});

test("every pod drops all capabilities, runs non-root with the default seccomp profile, opts out of service links, and only the generator Jobs mount a ServiceAccount token", () => {
  const podFiles = Object.entries(templates).filter(([, b]) =>
    /kind: (Deployment|StatefulSet|Job)\n/.test(b),
  );
  assert.ok(podFiles.length >= 6);
  for (const [file, body] of podFiles) {
    assert.match(
      body,
      /onecli\.podSecurityContext/,
      `${file}: pod securityContext`,
    );
    assert.match(
      body,
      /onecli\.containerSecurityContext/,
      `${file}: container securityContext`,
    );
    // Service links inject `<SERVICE>_PORT=tcp://...` for every Service in
    // the namespace; with the release named `onecli` that is
    // ONECLI_API_PORT / ONECLI_GATEWAY_PORT, names the public-origins
    // resolver reads. Nothing here relies on them.
    assert.match(
      body,
      /enableServiceLinks: false/,
      `${file}: enableServiceLinks: false`,
    );
    const mountsToken = /automountServiceAccountToken: true/.test(body);
    const allowed = ["job-secrets.yaml", "job-gateway-ca.yaml"].includes(file);
    assert.equal(mountsToken, allowed, `${file}: ServiceAccount token mount`);
  }
  assert.match(templates["_helpers.tpl"], /runAsNonRoot: true/);
  assert.match(templates["_helpers.tpl"], /drop: \["ALL"\]/);
  assert.match(templates["_helpers.tpl"], /type: RuntimeDefault/);
});

test("the web pod receives API_INTERNAL_URL so its /auth page-path forward reaches the api in-cluster", () => {
  assert.match(
    templates["web.yaml"],
    /API_INTERNAL_URL\n\s+value: \{\{ include "onecli\.apiUrl" \. \| quote \}\}/,
  );
});

test("the values the templates read are the values values.yaml declares", () => {
  const values = read("charts/onecli/values.yaml");
  const reads = new Set(
    [...allTemplates.matchAll(/\.Values\.([a-zA-Z.]+)/g)].map((m) => m[1]),
  );
  for (const path of reads) {
    if (path === "nameOverride" || path === "fullnameOverride") continue; // scaffold convention, intentionally undocumented
    const [head, ...rest] = path.split(".");
    assert.match(
      values,
      new RegExp(`^${head}:`, "m"),
      `values.yaml lacks ${head} (read as .Values.${path})`,
    );
    // Deeper keys: check each segment appears indented somewhere after the head.
    for (const seg of rest) {
      assert.match(
        values,
        new RegExp(`^\\s+${seg}:`, "m"),
        `values.yaml lacks ${seg} (read as .Values.${path})`,
      );
    }
  }
});

// ── pins against compose and the secret generator ───────────

/** `environment:` keys per compose service (top-level services only). */
const composeEnv = () => {
  const compose = read("docker/docker-compose.yml");
  const services = {};
  let current = null;
  let inEnv = false;
  for (const line of compose.split("\n")) {
    const service = line.match(/^ {2}([a-z][a-z-]*):\s*$/);
    if (service) {
      current = service[1];
      services[current] = new Set();
      inEnv = false;
    } else if (/^\S/.test(line)) current = null;
    else if (!current) continue;
    else if (/^ {4}environment:/.test(line)) inEnv = true;
    else if (/^ {4}[a-z_]+:/.test(line)) inEnv = false;
    else if (inEnv) {
      const env = line.match(/^ {6}([A-Z][A-Z0-9_]*):/);
      if (env) services[current].add(env[1]);
    }
  }
  return services;
};

/** Env names a chart template sets, shared helpers resolved. */
const chartEnv = (file) => {
  const body = templates[file];
  const names = new Set(
    [...body.matchAll(/- name: ([A-Z][A-Z0-9_]*)\n/g)].map((m) => m[1]),
  );
  if (body.includes('"onecli.publicUrlEnv"')) {
    names.add("ONECLI_EXTERNAL_URL");
    names.add("ONECLI_TRUSTED_ORIGINS");
  }
  const shared = body.match(/range list ((?:"[A-Z_]+" ?)+)/);
  if (shared)
    for (const m of shared[1].matchAll(/"([A-Z_]+)"/g)) names.add(m[1]);
  return names;
};

// Compose env the chart deliberately does not set, each with its reason.
// Adding a line here is a review decision: the default is to wire it.
const SINGLE_ORIGIN =
  "the chart serves one origin (externalUrl); split-host overrides go through extraEnv";
const PORTS_MODE =
  "ports-mode publish facts; the chart is proxy mode (https externalUrl) only";
const PUBLISH_ADDRESS =
  "compose's publish address, read only to tell whether the api port is on loopback (trusted-proxy default); the chart publishes no host ports";
const TLS_FILES =
  "the chart cannot serve TLS on the agent port yet (it mounts no files into the gateway): terminate TLS in front of the gateway";
const ROTATION_ONLY =
  "set only while rotating the key pepper, through api.extraEnv and gateway.extraEnv";
const KEY_ROTATION_ONLY =
  "set only while rotating the encryption key, through api.extraEnv, web.extraEnv and gateway.extraEnv";
const INTENTIONAL_GAPS = {
  api: {
    APP_URL: SINGLE_ORIGIN,
    API_URL: SINGLE_ORIGIN,
    GATEWAY_API_URL: SINGLE_ORIGIN,
    ONECLI_MCP_URL: SINGLE_ORIGIN,
    BETTER_AUTH_COOKIE_DOMAIN: SINGLE_ORIGIN,
    ONECLI_BIND_HOST: PUBLISH_ADDRESS,
    ONECLI_APP_PORT: PORTS_MODE,
    ONECLI_API_PORT: PORTS_MODE,
    ONECLI_GATEWAY_PORT: PORTS_MODE,
    CREDENTIAL_PEPPER_SECRET_OLD: ROTATION_ONLY,
    SECRET_ENCRYPTION_KEYS_OLD: KEY_ROTATION_ONLY,
  },
  web: {
    APP_URL: SINGLE_ORIGIN,
    API_URL: SINGLE_ORIGIN,
    GATEWAY_API_URL: SINGLE_ORIGIN,
    BETTER_AUTH_COOKIE_DOMAIN: SINGLE_ORIGIN,
    ONECLI_APP_PORT: PORTS_MODE,
    ONECLI_API_PORT: PORTS_MODE,
    ONECLI_GATEWAY_PORT: PORTS_MODE,
    SECRET_ENCRYPTION_KEYS_OLD: KEY_ROTATION_ONLY,
  },
  gateway: {
    APP_URL: SINGLE_ORIGIN,
    API_URL: SINGLE_ORIGIN,
    ONECLI_APP_PORT: PORTS_MODE,
    CREDENTIAL_PEPPER_SECRET_OLD: ROTATION_ONLY,
    SECRET_ENCRYPTION_KEYS_OLD: KEY_ROTATION_ONLY,
    GATEWAY_TLS_CERT_FILE: TLS_FILES,
    GATEWAY_TLS_KEY_FILE: TLS_FILES,
  },
};
const CHART_FILE = {
  api: "api.yaml",
  web: "web.yaml",
  gateway: "gateway.yaml",
  migrations: "job-migrations.yaml",
};

test("every env compose hands a service is wired by the chart or a documented intentional gap", () => {
  const compose = composeEnv();
  for (const [service, file] of Object.entries(CHART_FILE)) {
    assert.ok(compose[service]?.size, `compose lost the ${service} service`);
    const wired = chartEnv(file);
    const gaps = INTENTIONAL_GAPS[service] ?? {};
    for (const name of compose[service]) {
      assert.ok(
        wired.has(name) || name in gaps,
        `compose gives ${service} ${name} but charts/onecli/templates/${file} never sets it. ` +
          "Wire it (the Kubernetes self-host runs the same env contract), or add it to INTENTIONAL_GAPS with the reason.",
      );
    }
    // A stale allowlist entry hides the next real gap: every entry must
    // still be compose env the chart leaves unset.
    for (const name of Object.keys(gaps)) {
      assert.ok(
        compose[service].has(name) && !wired.has(name),
        `INTENTIONAL_GAPS.${service}.${name} is stale: drop it`,
      );
    }
  }
});

test("every application-Secret key a template reads is minted by the generator, in compose's shape", () => {
  const tool = templates["configmap-secret-tool.yaml"];
  const specs = tool.match(/const APP_SECRET_SPECS = \{([\s\S]*?)\n\s*\};/);
  assert.ok(specs, "configmap-secret-tool.yaml lost APP_SECRET_SPECS");
  const minted = Object.fromEntries(
    [...specs[1].matchAll(/^\s*([A-Z_]+): (.+?),?$/gm)].map((m) => [
      m[1],
      m[2],
    ]),
  );

  // Keys read from the application Secret, directly or through the helper.
  const consumed = new Set();
  for (const body of Object.values(templates)) {
    for (const m of body.matchAll(
      /name: \{\{ include "onecli\.secretsName" \. \}\}\n\s+key: ([A-Z_]+)/g,
    ))
      consumed.add(m[1]);
  }
  assert.ok(
    consumed.size >= 3,
    `expected the application keys, got ${[...consumed]}`,
  );
  for (const key of consumed) {
    assert.ok(
      key in minted,
      `templates read ${key} but the generator never mints it`,
    );
  }

  // The same keys scripts/lib/secrets.mjs mints for compose, so a value
  // moved between the two stacks is accepted by both.
  const specsMjs = read("scripts/lib/secrets.mjs");
  for (const key of Object.keys(minted)) {
    assert.ok(
      specsMjs.includes(`key: "${key}"`),
      `the chart mints ${key} but scripts/lib/secrets.mjs does not`,
    );
  }
});

// ── rendered output, when helm is available ───────────────────────────────

const helm = (() => {
  for (const candidate of ["helm", process.env.HELM]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["version", "--short"], { stdio: "pipe" });
      return candidate;
    } catch {}
  }
  return null;
})();

const render = (args) =>
  execFileSync(
    helm,
    [
      "template",
      "onecli",
      CHART,
      "--set",
      "externalUrl=https://onecli.example.test",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

test(
  "rendered: every container sets readOnlyRootFilesystem (api and web get an emptyDir /tmp)",
  { skip: !helm && "helm not on PATH" },
  () => {
    const out = render(["--set", "secrets.generate.enabled=true"]);
    const rw = out.match(/readOnlyRootFilesystem: false/g) ?? [];
    // The bundled postgres is the one container that must write its root.
    assert.ok(rw.length <= 1, `${rw.length} containers have a writable root`);
    assert.match(out, /mountPath: \/tmp/);
  },
);

test(
  "rendered: the ingress and the HTTPRoute agree on the split",
  { skip: !helm && "helm not on PATH" },
  () => {
    const out = render([
      "--set",
      "secrets.existingSecret=s",
      "--set",
      "ingress.enabled=true",
      "--set",
      "httpRoute.enabled=true",
      "--set",
      "httpRoute.parentRefs[0].name=eg",
    ]);
    for (const page of [
      "/auth/login",
      "/auth/signup",
      "/auth/cli",
      "/auth/forgot-password",
      "/auth/reset-password",
    ]) {
      assert.match(
        out,
        new RegExp(`path: ${page}\\n\\s+pathType: Exact`),
        `ingress exact ${page}`,
      );
      assert.match(
        out,
        new RegExp(`type: Exact, value: "${page}"`),
        `httproute exact ${page}`,
      );
    }
    for (const path of API_PATHS.exactPaths) {
      const escaped = path.replace(/[.\/]/g, "\\$&");
      assert.match(
        out,
        new RegExp(`path: ${escaped}\\n\\s+pathType: Exact`),
        `ingress exact ${path}`,
      );
      assert.match(
        out,
        new RegExp(`type: Exact, value: "${escaped}"`),
        `httproute exact ${path}`,
      );
    }
    // A prefix covers the bare path too, which /mcp needs.
    assert.match(out, /path: \/mcp\n\s+pathType: Prefix/);
    assert.match(out, /type: PathPrefix, value: "\/mcp"/);
    assert.match(out, /replacePrefixMatch: \//);
    assert.match(out, /hostnames:\n\s+- "onecli\.example\.test"/);
    assert.match(out, /host: "onecli\.example\.test"/);
  },
);

test(
  "rendered: refuses the configurations that cannot work",
  { skip: !helm && "helm not on PATH" },
  () => {
    const refuses = (args, message) => {
      assert.throws(
        () => render(args),
        (error) => String(error.stderr).includes(message),
        `expected the render to refuse with "${message}"`,
      );
    };
    refuses([], "secrets.existingSecret");
    refuses(
      ["--set", "secrets.existingSecret=s", "--set", "api.replicas=2"],
      "/api/replicas",
    );
    refuses(
      ["--set", "secrets.existingSecret=s", "--set", "database.enabled=false"],
      "database.external.existingSecret",
    );
    refuses(
      [
        "--set",
        "secrets.existingSecret=s",
        "--set",
        "database.external.url=postgresql://x",
      ],
      "pick one",
    );
    refuses(
      ["--set", "secrets.existingSecret=s", "--set", "gateway.replicas=2"],
      "gateway.replicas > 1 needs shared state",
    );
    // Shared stores make a second replica safe.
    render([
      "--set",
      "secrets.existingSecret=s",
      "--set",
      "gateway.replicas=2",
      "--set",
      "gateway.extraEnv[0].name=SHARED_STORE_URL",
      "--set",
      "gateway.extraEnv[0].value=redis://store.internal:6379",
    ]);
    // Only SHARED_STORE_URL counts: any other setting, here a store host
    // under another name, does not.
    refuses(
      [
        "--set",
        "secrets.existingSecret=s",
        "--set",
        "gateway.replicas=2",
        "--set",
        "gateway.extraEnv[0].name=STORE_HOST",
        "--set",
        "gateway.extraEnv[0].value=store.internal",
      ],
      "gateway.replicas > 1 needs shared state",
    );
    refuses(
      ["--set", "secrets.existingSecret=s", "--set", "agentProxy.scheme=htps"],
      "/agentProxy/scheme",
    );
  },
);

/** One rendered document by kind and name. */
const doc = (out, kind, name) =>
  out
    .split(/^---$/m)
    .find(
      (d) => d.includes(`kind: ${kind}\n`) && d.includes(`name: ${name}\n`),
    );

test(
  "rendered: the generator may patch only its own Secret",
  { skip: !helm && "helm not on PATH" },
  () => {
    // Render-level, so it also proves `$name` binds to `onecli-secrets`.
    // The newer keys being minted is implied by "every application-Secret
    // key a template reads is minted by the generator".
    const out = render(["--set", "secrets.generate.enabled=true"]);
    const role = doc(out, "Role", "onecli-secrets-generate");
    assert.match(
      role,
      /resources: \["secrets"\]\n\s+verbs: \["create"\]/,
      "create cannot be name-scoped (the name is in the body)",
    );
    assert.match(
      role,
      /resourceNames: \["onecli-secrets"\]\n\s+verbs: \["get", "patch"\]/,
    );
    assert.doesNotMatch(role, /"(update|delete|list|watch)"/);
  },
);
