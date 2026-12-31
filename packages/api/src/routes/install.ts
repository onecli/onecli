import { Hono } from "hono";
import { getSelfUrl } from "../providers";
import { markOnboardingCompleteByApiKey } from "../services/onboarding-service";
import { installConnectRoutes } from "./install-connect";
import { cliSignInBlock, deviceAuthBlock } from "./shell-fragments";

const API_KEY_PATTERN = /^oc_[a-f0-9]{64}$/;
const URL_PATTERN = /^https?:\/\/[a-zA-Z0-9._-]+(:\d+)?(\/[a-zA-Z0-9._/-]*)?$/;

// Coding-tool frameworks the script can suggest an alias for. `tool=` names
// the framework. Mirrors the CLI's `supportedAgents` table
// (internal/cli/run.go in onecli-cli). Nothing in the dashboard lists them.
const VALID_TOOLS = [
  "claude-code",
  "cursor",
  "codex",
  "hermes",
  "jcode",
  "opencode",
  "openclaw",
];

// Accepted but never offered: ids old dialogs / the onboarding survey still
// send. github-copilot predates the CLI-table alignment (the CLI has no
// dedicated copilot integration; `onecli run -- copilot` still works
// generically). Copied commands must never start failing.
const LEGACY_TOOLS = ["github-copilot"];

// `run` is the wrapped command when it differs from the alias name —
// OpenClaw's long-lived process is `openclaw gateway run`.
const TOOL_ALIASES: Record<
  string,
  { alias: string; label: string; run?: string }
> = {
  "claude-code": { alias: "claude", label: "Claude Code" },
  cursor: { alias: "cursor", label: "Cursor" },
  codex: { alias: "codex", label: "Codex" },
  hermes: { alias: "hermes", label: "Hermes" },
  jcode: { alias: "jcode", label: "jcode" },
  opencode: { alias: "opencode", label: "OpenCode" },
  openclaw: {
    alias: "openclaw",
    label: "OpenClaw",
    run: "openclaw gateway run",
  },
  "github-copilot": { alias: "copilot", label: "GitHub Copilot" },
};

export const installRoutes = () => {
  const app = new Hono();

  // GET /cli
  app.get("/cli", async (c) => {
    const key = c.req.query("key") ?? null;
    const url = c.req.query("url") ?? null;
    const tool = c.req.query("tool") ?? null;

    const knownTool = (id: string) =>
      VALID_TOOLS.includes(id) || LEGACY_TOOLS.includes(id);

    if (key && !API_KEY_PATTERN.test(key)) {
      return c.json({ error: "Invalid API key format" }, 400);
    }
    if (url && !URL_PATTERN.test(url)) {
      return c.json({ error: "Invalid URL format" }, 400);
    }
    if (tool && !knownTool(tool)) {
      return c.json({ error: "Invalid tool identifier" }, 400);
    }

    // Running the script = leaving onboarding. Mark it the instant the curl is
    // fetched (not when a session later starts), so anyone exits onboarding
    // mode even if the install script errors out partway.
    if (key) await markOnboardingCompleteByApiKey(key).catch(() => {});

    const onecliUrl = url ?? getSelfUrl();
    const script = buildScript(key, onecliUrl, tool);

    return new Response(script, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  });

  // GET /connect: the script that connects a place with the agent session
  // token it already holds.
  app.route("/connect", installConnectRoutes());

  return app;
};

const buildScript = (
  apiKey: string | null,
  onecliUrl: string,
  tool: string | null,
): string => {
  const parts: string[] = [
    "#!/bin/sh",
    "set -e",
    "",
    'echo ""',
    'echo "  ╔════════════════════════════════════╗"',
    'echo "  ║         OneCLI CLI Setup           ║"',
    'echo "  ╚════════════════════════════════════╝"',
    'echo ""',
    "",
    // ONECLI_API_HOST, not ONECLI_URL: the old name collided with the
    // dashboard-URL meaning elsewhere; this one says what it is — the api
    // host the CLI talks to. Regenerated per fetch, so the rename is safe.
    `ONECLI_API_HOST="${onecliUrl}"`,
  ];

  if (apiKey) {
    parts.push(`ONECLI_API_KEY="${apiKey}"`);
  } else {
    parts.push(...deviceAuthBlock(onecliUrl));
  }

  parts.push(
    "",
    "# ── Install OneCLI CLI ──",
    'echo "  Installing OneCLI CLI..."',
    "# `|| true`: a failed install is told below, in words, not by set -e.",
    "curl -fsSL https://onecli.sh/cli/install 2>/dev/null | sh >/dev/null 2>&1 || true",
    'export PATH="$HOME/.local/bin:$PATH"',
    "",
    "# ── Configure the CLI and sign it in ──",
    "# Nothing here is silent: a step that fails says so and the script ends",
    "# with 1, so nobody is told the CLI is ready when it is not.",
    "if ! command -v onecli >/dev/null 2>&1; then",
    '  echo "  The OneCLI CLI was not installed."',
    '  echo "  Install it yourself, then sign in:"',
    '  echo ""',
    '  echo "    curl -fsSL https://onecli.sh/cli/install | sh"',
    '  echo "    onecli login"',
    '  echo ""',
    "  exit 1",
    "fi",
    'if ! onecli config set api-host "$ONECLI_API_HOST" >/dev/null 2>&1; then',
    '  echo "  The OneCLI CLI is installed, but it did not take the API address."',
    '  echo "  Set it yourself, then sign in:"',
    '  echo ""',
    '  echo "    onecli config set api-host $ONECLI_API_HOST"',
    '  echo "    onecli login"',
    '  echo ""',
    "  exit 1",
    "fi",
    ...cliSignInBlock(),
    'if [ "$ONECLI_SIGNED_IN" != "1" ]; then',
    '  echo "  The OneCLI CLI is installed, but it could not sign in with this key."',
    '  echo "  Sign in yourself:"',
    '  echo ""',
    '  echo "    onecli login"',
    '  echo ""',
    "  exit 1",
    "fi",
  );

  parts.push(
    "",
    'echo ""',
    'echo "  ╔════════════════════════════════════╗"',
    'echo "  ║      ✓ OneCLI CLI is ready!        ║"',
    'echo "  ╚════════════════════════════════════╝"',
    'echo ""',
    'echo "  You can now use the OneCLI CLI:"',
    'echo ""',
    'echo "    onecli --help"',
    'echo ""',
  );

  if (tool) {
    const aliasInfo = TOOL_ALIASES[tool];
    if (aliasInfo) {
      const run = aliasInfo.run ?? aliasInfo.alias;
      parts.push(
        "# ── Shell alias suggestion ──",
        'SHELL_RC_NAME=".bashrc"',
        'if [ -n "$ZSH_VERSION" ] || [ "$(basename "$SHELL" 2>/dev/null)" = "zsh" ]; then',
        '  SHELL_RC_NAME=".zshrc"',
        "fi",
        "",
        'echo "  ─────────────────────────────────────"',
        'echo ""',
        `echo "  💡 Add a shortcut for ${aliasInfo.label}:"`,
        'echo ""',
        // The bare echo first: a file that does not end in a newline would
        // join the alias to its last line.
        `echo "    { echo; echo 'alias ${aliasInfo.alias}=\\"onecli run -- ${run}\\"'; } >> ~/$SHELL_RC_NAME"`,
        'echo ""',
        'echo "  Then reload your shell:"',
        'echo ""',
        'echo "    source ~/$SHELL_RC_NAME"',
        'echo ""',
        `echo "  After that, just run: ${aliasInfo.alias}"`,
        'echo ""',
        'echo ""',
      );
    }
  }

  parts.push(
    "",
    "# ── Notify OneCLI Cloud ──",
    'curl -fsSL -X POST "$ONECLI_API_HOST/v1/onboarding/install-complete" \\',
    '  -H "X-API-Key: $ONECLI_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"type":"cli-install"}\' >/dev/null 2>&1 || true',
  );

  return parts.join("\n");
};
