import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { actionShell, runShell } from "./lib/action-shell.mjs";

// Pins the libclang action (.github/actions/libclang): it downloads nothing
// when the runner image has the libclang that bindgen loads together with
// that clang's own headers, and installs both when it does not, so a job
// never reaches the build without them.

/** Where the action looks for the image's LLVM installs. */
const LLVM_HOME = "/usr/lib/llvm-";

/** What the ubuntu-26.04 image has for one clang (read off a runner). */
const clang = (version) => [
  `${version}/lib/libclang-${version}.so.1`,
  `${version}/lib/libclang-${version}.so.${version}`,
  `${version}/lib/libclang-cpp.so.${version}.1`,
  `${version}/lib/clang/${version}/include/stddef.h`,
];
const isHeader = (file) => file.endsWith("/stddef.h");
const libraryOnly = (version) => clang(version).filter((f) => !isHeader(f));
const headersOnly = (version) => clang(version).filter(isHeader);

/**
 * Runs the action's real shell over a scratch image that holds `files`
 * (each under `/usr/lib/llvm-`), with `sudo` stubbed: it records what it was
 * asked to run, and fails the call that matches `failOn`. Returns the exit
 * status, the commands asked of sudo and what the action printed.
 */
const runAction = ({ files, failOn = null }) => {
  const dir = mkdtempSync(join(tmpdir(), "libclang-"));
  const home = join(dir, "llvm-");
  for (const file of files) {
    mkdirSync(dirname(home + file), { recursive: true });
    writeFileSync(home + file, "");
  }
  const shell = actionShell("libclang");
  assert.ok(shell.includes(LLVM_HOME), `the action looks in ${LLVM_HOME}*`);
  const stubs = `
    sudo() {
      echo "$*" >> "${dir}/sudo"
      ${failOn ? `case "$*" in *"${failOn}"*) return 100;; esac` : ""}
    }
  `;
  const run = runShell(stubs + shell.replaceAll(LLVM_HOME, home));
  const asked = join(dir, "sudo");
  const sudo = existsSync(asked)
    ? readFileSync(asked, "utf8").trim().split("\n")
    : [];
  rmSync(dir, { recursive: true });
  return { ...run, sudo };
};

const INSTALL = [
  "apt-get update -qq",
  "apt-get install -y -qq --no-install-recommends libclang-dev clang",
];

test("the libclang action downloads nothing when the image has what bindgen loads", () => {
  const images = {
    "the runner image": [
      [...clang(20), ...clang(21), ...clang(22)],
      "libclang-22.so.22",
    ],
    // The name the `libclang-dev` package adds is one bindgen takes too.
    "the unversioned name": [
      ["21/lib/libclang.so", ...headersOnly(21)],
      "libclang.so",
    ],
    // By version, not by name: 21 is newer than 9.
    "an older library with no headers": [
      [...libraryOnly(9), ...clang(21)],
      "libclang-21.so.21",
    ],
  };
  for (const [what, [files, library]] of Object.entries(images)) {
    const run = runAction({ files });
    assert.equal(run.status, 0, `${what}: ${run.out}`);
    assert.deepEqual(run.sudo, [], `${what}: nothing is installed`);
    assert.ok(run.out.trim().endsWith(`/${library}`), `${what}: ${run.out}`);
  }
});

test("the libclang action installs when the image lacks what bindgen loads", () => {
  const images = {
    "nothing at all": [],
    "headers and no library": headersOnly(21),
    "a library and no headers": libraryOnly(21),
    // libclang-cpp is the C++ library: bindgen cannot load it.
    "libclang-cpp alone": ["21/lib/libclang-cpp.so.21.1", ...headersOnly(21)],
    // bindgen loads 22, and 21's headers are not its own.
    "a newer library with no headers": [...clang(21), ...libraryOnly(22)],
  };
  for (const [what, files] of Object.entries(images)) {
    const run = runAction({ files });
    assert.equal(run.status, 0, `${what}: ${run.out}`);
    assert.deepEqual(run.sudo, INSTALL, what);
  }
});

test("the libclang action fails when the install it needs fails", () => {
  // Otherwise the failure shows up minutes later, as a bindgen panic.
  for (const failOn of ["apt-get update", "apt-get install"]) {
    const run = runAction({ files: [], failOn });
    assert.notEqual(run.status, 0, `${failOn} failed and the step passed`);
  }
});
