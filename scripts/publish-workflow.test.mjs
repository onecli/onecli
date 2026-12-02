import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Pins the publish contract three ways: the publish.yml matrix, the
// docker/*.Dockerfile set, and the image names docker/docker-compose.yml
// pulls must all agree — the failure this prevents is a compose that pulls
// `ghcr.io/onecli/onecli-<service>` images no workflow ever published, which
// breaks every clean-machine install. Also pins the repository guard that
// keeps both workflows inert outside onecli/onecli, and the prerelease gate
// that keeps an -rc tag from capturing `latest`. And pins what makes a
// published image checkable: provenance and a package list on every build,
// a signature on every image manifest that is read back before the job
// ends, and the identity token held only by the jobs that sign.

const read = (rel) =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");

const publishYml = read(".github/workflows/publish.yml");
const releaseYml = read(".github/workflows/release.yml");
const composeYml = read("docker/docker-compose.yml");
const selfHostingDoc = read("docs/self-hosting.md");

// The two matrix lines (build + merge jobs). `include:` entries and the
// arch axis don't match this shape, so the extraction can't over-collect.
const serviceLines = [
  ...publishYml.matchAll(/^\s*service: \[([^\]]+)\]\s*$/gm),
];
const services = new Set(
  serviceLines[0]?.[1].split(",").map((s) => s.trim()) ?? [],
);

test("publish.yml has exactly two identical service matrices (build + merge)", () => {
  assert.equal(serviceLines.length, 2);
  assert.equal(serviceLines[0][1], serviceLines[1][1]);
  assert.ok(services.size > 0);
});

test("the matrix equals the docker/*.Dockerfile set", () => {
  const dockerfiles = readdirSync(
    fileURLToPath(new URL("../docker", import.meta.url)),
  )
    .filter((f) => f.endsWith(".Dockerfile"))
    .map((f) => f.replace(/\.Dockerfile$/, ""));
  assert.deepEqual(new Set(dockerfiles), services);
});

test("every image the compose pulls is in the matrix", () => {
  // Captures the `-<service>` suffix and stops at the tag colon; the legacy
  // all-in-one `ghcr.io/onecli/onecli:` (no dash suffix) intentionally
  // doesn't match.
  const pulled = [
    ...composeYml.matchAll(/ghcr\.io\/onecli\/onecli-([a-z0-9-]+):/g),
  ].map((m) => m[1]);
  assert.ok(pulled.length > 0);
  for (const name of pulled)
    assert.ok(services.has(name), `compose pulls unpublished image: ${name}`);
});

const jobBlocks = (yml) => {
  const tail = yml.slice(yml.indexOf("\njobs:"));
  const blocks = [];
  for (const line of tail.split("\n")) {
    const job = line.match(/^ {2}([\w-]+):\s*$/);
    if (job) blocks.push({ name: job[1], body: "" });
    else if (blocks.length) blocks[blocks.length - 1].body += `${line}\n`;
  }
  return blocks;
};

test("every job in both workflows carries the onecli/onecli repository guard", () => {
  const all = [...jobBlocks(publishYml), ...jobBlocks(releaseYml)];
  assert.ok(all.length >= 3);
  for (const { name, body } of all)
    assert.match(
      body,
      /^ {4}if: github\.repository == 'onecli\/onecli'$/m,
      `job "${name}" is missing the repository guard`,
    );
});

test("the latest tag is gated off prerelease refs", () => {
  assert.match(
    publishYml,
    /type=raw,value=latest,enable=\$\{\{ !contains\(github\.ref_name, '-'\) \}\}/,
  );
  assert.doesNotMatch(publishYml, /type=raw,value=latest\s*$/m);
});

// sigstore/cosign-installer publishes floating major tags only up to v3.
// `@v4` does not exist, so the chart job dies in "Set up job" before any
// step runs (release 2.11.0). A tag-push job runs nowhere else first, so
// this is the only gate between a floating pin and a broken release. The
// ref is a commit SHA (pinned-actions.test.mjs), and its comment names the
// exact v4 release it was resolved from. The two signing jobs install the
// same release, so an image and its chart are never signed by two versions.
test("cosign-installer is pinned to one exact v4 release in both signing jobs", () => {
  const refs = [
    ...publishYml.matchAll(
      /uses: sigstore\/cosign-installer@(\S+)(?: +# +(\S+))?/g,
    ),
  ].map((m) => ({ ref: m[1], release: m[2] }));
  assert.equal(
    refs.length,
    2,
    "the merge job and the chart job each install cosign exactly once",
  );
  for (const { ref, release } of refs) {
    assert.match(
      ref,
      /^[0-9a-f]{40}$/,
      `cosign-installer@${ref} is not a full commit SHA`,
    );
    assert.match(
      release ?? "",
      /^v4\.\d+\.\d+$/,
      `cosign-installer's comment ${release} is not an exact v4.x.y release`,
    );
  }
  assert.deepEqual(
    refs[0],
    refs[1],
    "the merge job and the chart job install different cosign releases",
  );
});

/** A job's steps as raw text, comment lines dropped so a comment that names
 * a command never counts as the command. */
const jobSteps = (body) =>
  body
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n")
    .split(/^ {6}- /m)
    .slice(1);

// Provenance says which commit and workflow built an image; the package
// list says what is inside it. Both are inputs of the build step, set
// explicitly: the action's own default depends on whether the repository is
// public, and it never writes a package list unasked.
test("every image build writes max-mode provenance and a package list", () => {
  const builds = jobBlocks(publishYml).flatMap(({ name, body }) =>
    jobSteps(body)
      .filter((step) => /uses: docker\/build-push-action@/.test(step))
      .map((step) => ({ name, step })),
  );
  assert.equal(
    builds.length,
    publishYml.match(/^\s*uses: docker\/build-push-action@/gm)?.length ?? 0,
    "a build-push step sits outside the jobs/steps layout",
  );
  assert.ok(builds.length >= 1, "publish.yml builds no image");
  for (const { name, step } of builds) {
    assert.match(
      step,
      /^ {10}provenance: mode=max$/m,
      `job "${name}": a build step without provenance: mode=max`,
    );
    assert.match(
      step,
      /^ {10}sbom: true$/m,
      `job "${name}": a build step without sbom: true`,
    );
  }
});

// `id-token: write` lets a job mint an identity token that a signature is
// issued against. A job that runs a Dockerfile (the build matrix) holding
// it could sign anything as this workflow, so only the two jobs that sign
// may have it, and nothing may grant it workflow-wide.
test("only the jobs that sign hold id-token: write, each with its own permissions", () => {
  const head = publishYml.slice(0, publishYml.indexOf("\njobs:"));
  assert.doesNotMatch(
    head,
    /^permissions:/m,
    "publish.yml grants permissions workflow-wide",
  );
  const jobs = jobBlocks(publishYml);
  assert.deepEqual(
    jobs.map(({ name }) => name),
    ["build", "merge", "chart"],
    "a job was added, removed or renamed: decide its permissions here",
  );
  for (const { name, body } of jobs) {
    const block = body.match(/^ {4}permissions:\n((?: {6}\S.*\n)+)/m)?.[1];
    assert.ok(block, `job "${name}" has no permissions block of its own`);
    const granted = block
      .trim()
      .split("\n")
      .map((line) => line.trim());
    const expected =
      name === "build"
        ? ["contents: read", "packages: write"]
        : ["contents: read", "packages: write", "id-token: write"];
    assert.deepEqual(
      granted,
      expected,
      `job "${name}" holds permissions other than the ones it needs`,
    );
  }
});

// The signature is what a self-hoster checks, so three things must hold in
// the job that pushes the manifest: it signs a digest (a tag can be moved
// after signing), it signs after the manifest exists, and it reads the
// signature back with the exact workflow identity and issuer before the job
// can pass.
test("the merge job signs each image manifest by digest, then verifies it", () => {
  const merge = jobBlocks(publishYml).find(({ name }) => name === "merge");
  assert.ok(merge, "publish.yml has a merge job");
  const steps = jobSteps(merge.body);
  const at = (pattern) => steps.findIndex((step) => pattern.test(step));
  const pushed = at(/docker buildx imagetools create /);
  const resolved = at(/^name: Resolve manifest digest$/m);
  const installed = at(/uses: sigstore\/cosign-installer@/);
  const signed = at(/cosign sign /);
  const verified = at(/cosign verify /);
  for (const [label, index] of Object.entries({
    "manifest push": pushed,
    "digest resolve": resolved,
    "cosign install": installed,
    sign: signed,
    verify: verified,
  }))
    assert.ok(index >= 0, `the merge job has no ${label} step`);
  assert.ok(pushed < resolved, "the digest is resolved before the push");
  assert.ok(
    resolved < signed,
    "the image is signed before its digest is known",
  );
  assert.ok(installed < signed, "cosign is used before it is installed");
  assert.ok(signed < verified, "the signature is verified before it exists");

  assert.match(
    steps[resolved],
    /\[\[ ! "\$digest" =~ \^sha256:\[0-9a-f\]\{64\}\$ \]\]/,
    "the resolve step does not refuse a value that is not a sha256 digest",
  );
  const target = '"${IMAGE}@${DIGEST}"';
  const digestEnv = /^ {10}DIGEST: \$\{\{ steps\.digest\.outputs\.value \}\}$/m;
  for (const index of [signed, verified]) {
    assert.ok(
      steps[index].includes(target),
      "cosign is not given the image by digest",
    );
    assert.match(steps[index], digestEnv);
    assert.doesNotMatch(
      steps[index],
      /^ +(continue-on-error: *true|if:)/m,
      "signing and verifying must run unconditionally and fail the job",
    );
  }
  assert.match(
    steps[signed],
    /^ {8}run: cosign sign --yes "\$\{IMAGE\}@\$\{DIGEST\}"$/m,
    "the sign step is not the one keyless cosign sign command",
  );
  assert.match(
    steps[verified],
    /^ {10}IDENTITY: https:\/\/github\.com\/\$\{\{ github\.repository \}\}\/\.github\/workflows\/publish\.yml@\$\{\{ github\.ref \}\}$/m,
    "verify does not pin the exact workflow identity",
  );
  assert.match(steps[verified], /--certificate-identity "\$IDENTITY" \\$/m);
  assert.match(
    steps[verified],
    /--certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com \\$/m,
    "verify does not pin the GitHub Actions issuer",
  );
  assert.equal(
    publishYml.match(/cosign sign /g)?.length,
    2,
    "cosign sign runs somewhere other than the merge and chart jobs",
  );
});

// The self-hosting guide gives the one command that checks a signature. Its
// identity pattern is typed by hand, far from the workflow it describes: if
// the workflow file is renamed or the pattern loosened, every reader's check
// either fails on a good image or passes on one this workflow never built.
test("the documented verify command accepts this workflow on a release tag and nothing else", () => {
  const command = selfHostingDoc.match(
    /^cosign verify ghcr\.io\/onecli\/onecli-[a-z]+:<version> \\\n {2}--certificate-identity-regexp '([^'\n]+)' \\\n {2}--certificate-oidc-issuer (\S+)$/m,
  );
  assert.ok(command, "docs/self-hosting.md lost the cosign verify command");
  assert.equal(command[2], "https://token.actions.githubusercontent.com");
  const identity = new RegExp(command[1]);
  const signedAs = (repository, file, ref) =>
    `https://github.com/${repository}/.github/workflows/${file}@${ref}`;
  assert.ok(
    identity.test(signedAs("onecli/onecli", "publish.yml", "refs/tags/v3.0.0")),
    "the documented pattern rejects a real release signature",
  );
  for (const other of [
    signedAs("onecli/onecli", "publish.yml", "refs/heads/main"),
    signedAs("onecli/onecli", "release.yml", "refs/tags/v3.0.0"),
    signedAs("onecli/onecli-fork", "publish.yml", "refs/tags/v3.0.0"),
    signedAs("someone/onecli", "publish.yml", "refs/tags/v3.0.0"),
    `x${signedAs("onecli/onecli", "publish.yml", "refs/tags/v3.0.0")}`,
    signedAs("onecli/onecli", "publishXyml", "refs/tags/v3.0.0"),
  ])
    assert.ok(
      !identity.test(other),
      `the documented pattern accepts a signature made as ${other}`,
    );
  // Only the section that holds the command counts: the guide names some
  // images elsewhere, which says nothing about verifying them.
  const section = selfHostingDoc.slice(command.index).split(/^## /m, 1)[0];
  for (const service of services)
    assert.ok(
      section.includes(`\`onecli-${service}\``),
      `the guide does not tell the reader to verify onecli-${service}`,
    );
});

// `helm registry login` writes helm's own registry config, which cosign
// does not read: the chart pushed and the signature upload came back
// UNAUTHORIZED (release 2.11.1). docker/login-action writes the Docker
// credential store, which helm falls back to and cosign reads, so one
// login serves both tools.
test("the chart job logs in through docker/login-action, never helm registry login", () => {
  const chart = jobBlocks(publishYml).find(({ name }) => name === "chart");
  assert.ok(chart, "publish.yml has a chart job");
  const steps = chart.body
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  assert.doesNotMatch(steps, /helm registry login/);
  assert.match(steps, /uses: docker\/login-action@\S+/);
  assert.match(steps, /registry: \$\{\{ env\.REGISTRY \}\}/);
});
