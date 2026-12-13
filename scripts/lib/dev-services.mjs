// Which packages `pnpm dev` runs ON THE HOST — the one place that fact lives.
//
// `turbo run dev` runs the `dev` task of every package that defines one, so
// "does this package have a dev script?" silently decides what `pnpm dev`
// starts. The fan-out is declared here and pinned by
// scripts/dev-fanout.test.mjs: CI never launches `pnpm dev`, so a test is the
// only thing standing between a renamed script and a changed dev command.

/** The services a developer expects `pnpm dev` to start. */
export const HOST_DEV_PACKAGES = [
  "@onecli/web",
  "@onecli/api-server",
  "@onecli/gateway",
];
