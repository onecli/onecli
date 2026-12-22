import { afterEach } from "vitest";

// Everything below is DOM-only. The node-env suites (the default environment)
// never mount anything, and importing jest-dom + RTL there costs far more
// than their tests do, so load them only when a DOM exists. A node-env file
// that reaches for a jest-dom matcher fails loudly ("invalid chai property")
// instead: give it the `// @vitest-environment jsdom` docblock.
if (typeof globalThis.window !== "undefined") {
  // Registers the jest-dom matchers (toBeInTheDocument, toBeDisabled, …) on
  // vitest's expect.
  await import("@testing-library/jest-dom/vitest");
  const { cleanup, configure } = await import("@testing-library/react");

  // How long a `findBy…` or a `waitFor` keeps looking: 4 s, where Testing
  // Library gives 1 s. On a quiet machine nothing needs it (the whole
  // suite runs in under two minutes). On a loaded one (a developer's Mac
  // running several suites at once) a first render and its reads can
  // take longer than 1 s, and the wait then fails with its assertion's
  // diff (a number still empty), which reads as a wrong value and is a
  // timeout. 4 s and not the case's whole 5 s: a wait that runs out must
  // still fail with its own message before the case's limit ends it
  // without one.
  configure({ asyncUtilTimeout: 4000 });

  // RTL auto-cleans only when a global afterEach exists; this suite keeps
  // explicit vitest imports (no `globals: true`), so register it ourselves.
  afterEach(cleanup);

  // jsdom ships no ResizeObserver, and Radix's popper-backed primitives
  // (tooltip, popover, select, dropdown) read it on mount - without this a
  // component test that renders one dies with a bare ReferenceError deep in
  // a layout effect.
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
}
