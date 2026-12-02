import { build } from "esbuild";

// Production bundle: inline the app plus its @onecli/* workspace deps (which
// export raw .ts), keep every npm package external so it resolves from
// node_modules at runtime — @prisma/client in particular loads its native
// query engine and schema.prisma from its own directory and cannot be bundled.
const bundle = (entry, outfile) =>
  build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    plugins: [
      {
        name: "external-node-modules",
        setup(builder) {
          // Bare specifiers only: relative ("./"), absolute ("/"), and
          // package-internal "#" subpath imports stay with esbuild's resolver.
          builder.onResolve({ filter: /^[^./#]/ }, (args) =>
            args.path.startsWith("@onecli/") ||
            args.path.startsWith("@private/")
              ? undefined
              : { external: true },
          );
        },
      },
    ],
  });

await bundle("src/index.ts", "dist/index.mjs");
// The vault data move, a one-shot command run from the same image.
await bundle("src/vault-move.ts", "dist/vault-move.mjs");
// The ciphertext re-encrypt pass, a one-shot command run from the same image.
await bundle("src/ciphertext-rewrap.ts", "dist/ciphertext-rewrap.mjs");
