/**
 * Where a sandboxed agent can run, as New agent session offers them, in
 * its order. Each names the docs page a prompt sends a coding agent to,
 * and the section to follow there: those headings are a contract with the
 * docs (`guides/sandboxes/*`).
 */

/** A docs page and what to follow on it, as a prompt says it. */
export interface DocsSection {
  /** Its path under `https://onecli.sh/docs/`, with no extension. */
  page: string;
  /** The section's heading, or two, quoted as the prompt says them. */
  follow: string;
}

export interface Sandbox {
  id: string;
  /** Its word on its tile. */
  label: string;
  /** Its word over its steps. */
  title: string;
  icon: string | null;
  /** The icon on a dark background, when the mark is dark itself. */
  darkIcon?: string;
  /** The `provider` label a session there sends (the docs' `--provider`).
   *  Null: any, for a sandbox of another kind. */
  provider: string | null;
  /** What it makes: "sandboxes", or "containers" for Docker. */
  boxes: "sandboxes" | "containers";
  /** One of them, in a sentence: "an E2B sandbox". */
  one: string;
  /** Every one of them, in a sentence: "each E2B sandbox". */
  each: string;
  /** The machine "Create auth key" makes for it, one per vault. */
  machineName: string;
  /** Your coding agent starts one from a terminal. Null: only code can
   *  (Modal). */
  terminal: DocsSection | null;
  /** Code starts each one, with its own session. */
  code: DocsSection;
}

const TERMINAL = '"From a terminal"';
const CODE = '"From your code"';
const ANY_PROVIDER: DocsSection = {
  page: "guides/sandboxes",
  follow: '"How it works" and "Any other provider"',
};

const provider = (
  id: string,
  label: string,
  page: string,
  marks: Pick<Sandbox, "icon" | "darkIcon">,
  { terminal = true }: { terminal?: boolean } = {},
): Sandbox => ({
  id,
  label,
  title: label,
  ...marks,
  provider: id,
  boxes: "sandboxes",
  one: `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label} sandbox`,
  each: `each ${label} sandbox`,
  machineName: `${label} sandboxes`,
  terminal: terminal
    ? { page: `guides/sandboxes/${page}`, follow: TERMINAL }
    : null,
  code: { page: `guides/sandboxes/${page}`, follow: CODE },
});

export const SANDBOXES: readonly Sandbox[] = [
  provider("e2b", "E2B", "e2b", { icon: "/icons/e2b.png" }),
  provider("daytona", "Daytona", "daytona", {
    icon: "/icons/daytona.svg",
    darkIcon: "/icons/daytona-light.svg",
  }),
  provider(
    "modal",
    "Modal",
    "modal",
    { icon: "/icons/modal.svg" },
    { terminal: false },
  ),
  provider("vercel", "Vercel", "vercel-sandbox", {
    icon: "/icons/vercel.svg",
    darkIcon: "/icons/vercel-light.svg",
  }),
  provider("boat", "boat", "boat", { icon: "/icons/boat.svg" }),
  {
    id: "docker",
    label: "Docker",
    title: "Docker",
    icon: "/icons/docker.svg",
    darkIcon: "/icons/docker-light.svg",
    provider: "docker",
    boxes: "containers",
    one: "a Docker container",
    each: "each Docker container",
    machineName: "Docker containers",
    terminal: {
      page: "guides/servers-and-ci",
      follow: '"Start a session" and "Docker"',
    },
    code: ANY_PROVIDER,
  },
  {
    id: "other",
    label: "Another one",
    title: "Your sandboxes",
    icon: null,
    provider: null,
    boxes: "sandboxes",
    one: "my sandbox",
    each: "each sandbox",
    machineName: "Sandboxes",
    terminal: { page: "guides/sandboxes", follow: TERMINAL },
    code: ANY_PROVIDER,
  },
];

/** A `provider` label in words: "E2B", "boat". Null: one this build does
 *  not offer. */
export const providerLabel = (label: string): string | null =>
  SANDBOXES.find((sandbox) => sandbox.provider === label)?.label ?? null;
