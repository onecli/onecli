import type { PolicyOrigins } from "@/lib/policy-origins";

/** No external sign-in, payment, analytics or challenge scripts in this build. */
export const policyOrigins = (): PolicyOrigins => ({
  script: [],
  connect: [],
  frame: [],
});
