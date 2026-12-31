import { test } from "node:test";
import assert from "node:assert/strict";

import { withDevDefaults } from "./dev-defaults.mjs";

// CI never launches `pnpm dev`, so this is what notices a lost default. The
// api finds a gateway on this machine by itself only while the public address
// is localhost: behind a tunnel it needs to be told.
test("the api is told where the local gateway is, behind a tunnel too", () => {
  for (const env of [{}, { ONECLI_EXTERNAL_URL: "https://tunnel.example.com" }])
    assert.equal(
      withDevDefaults(env).GATEWAY_INTERNAL_URL,
      "http://localhost:10255",
    );
});

test("a value of your own beats the default, an empty one included", () => {
  for (const own of ["http://gateway.example.test:10255", ""])
    assert.equal(
      withDevDefaults({ GATEWAY_INTERNAL_URL: own }).GATEWAY_INTERNAL_URL,
      own,
    );
});
