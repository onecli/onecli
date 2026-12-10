/**
 * The commands the onecli CLI has, for tests of the shell scripts this API
 * serves (`/v1/install/cli`, `/migrate/nanoclaw`). A script that names a
 * command the CLI does not have fails at a person's terminal, often with
 * its output thrown away, so each script's test holds every `onecli <word>`
 * in it against this list.
 *
 * The list is the CLI's own, taken from onecli-cli at 310a774: the commands
 * `internal/cli/root.go` registers and the `completion` cobra adds, which
 * `onecli --help` prints. It has no
 * `auth` group: that went with this change. Change the list only with the
 * CLI, and name the CLI commit it was taken from here.
 *
 * This is a copy made by hand, and nothing fails when the CLI moves on. To
 * refresh it: in a checkout of onecli-cli at the commit to pin, run
 * `go run ./cmd/onecli --help` and take the first word of every line under
 * its three headings ("Agent commands", "Owner commands", "Other
 * commands"), in that order. Put them below, write the new commit above,
 * and run this package's tests: a served script that still names a command
 * the CLI dropped then fails by name. A CLI change that adds, renames or
 * removes a top-level command updates this file in the same round.
 */
export const ONECLI_COMMANDS: readonly string[] = [
  // Agent commands
  "connect",
  "status",
  "services",
  "check",
  "request",
  "exec",
  "run",
  "attach",
  "disconnect",
  // Owner commands
  "login",
  "logout",
  "whoami",
  "vaults",
  "sessions",
  "requests",
  "keys",
  "demo",
  // Other commands
  "config",
  "sandbox",
  "version",
  "update",
  "completion",
  "help",
];

/**
 * Every command of the CLI a script names: the word after `onecli`, in a
 * line the script runs and in a line it prints for a person to run. Not a
 * command: `--help`, a path (`~/.onecli/...`, `onecli.sh`) and docker's
 * project name (`-p onecli ps`).
 */
export const onecliCommandsIn = (script: string): string[] => {
  const found = new Set<string>();
  for (const match of script.matchAll(
    /(?<![\w./-])(?<!-p )onecli ([a-z][a-z-]*)/g,
  )) {
    const word = match[1];
    if (word) found.add(word);
  }
  return [...found].sort();
};

/**
 * A stand-in `onecli` for a script run in a test: a shell program that
 * behaves as the CLI does where a script can go wrong. It refuses a command
 * the CLI does not have and a key given as an argument (exit 1, as the CLI),
 * and writes each call's arguments and what it was sent on stdin to
 * `$ONECLI_STAND_IN_LOG`. `login --api-key -` fails when
 * `$ONECLI_STAND_IN_REFUSE_LOGIN` is set, as for a key the server refuses.
 */
export const onecliStandIn = (): string =>
  [
    "#!/bin/sh",
    'printf \'%s\\n\' "onecli $*" >> "$ONECLI_STAND_IN_LOG"',
    'case "$1" in',
    `  ${ONECLI_COMMANDS.join("|")}) ;;`,
    '  *) echo "unknown command \\"$1\\" for \\"onecli\\"" >&2; exit 1 ;;',
    "esac",
    'if [ "$1" = "login" ]; then',
    '  if [ "$2" != "--api-key" ] || [ "$3" != "-" ] || [ $# -ne 3 ]; then',
    '    echo "a key is never taken on the command line: use --api-key -" >&2',
    "    exit 1",
    "  fi",
    '  printf \'%s\\n\' "stdin $(cat)" >> "$ONECLI_STAND_IN_LOG"',
    '  if [ -n "$ONECLI_STAND_IN_REFUSE_LOGIN" ]; then',
    '    echo "invalid API key: the server rejected this key" >&2',
    "    exit 1",
    "  fi",
    '  echo \'{"status": "ok", "email": "ada@example.com"}\'',
    "fi",
    'if [ "$1" = "whoami" ]; then',
    '  echo \'{"email": "ada@example.com"}\'',
    "fi",
    "exit 0",
    "",
  ].join("\n");
