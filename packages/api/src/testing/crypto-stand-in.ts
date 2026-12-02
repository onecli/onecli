/**
 * The two members every crypto service has beyond sealing and opening
 * (`lib/crypto-types.ts`), for a test's stand-in backend: it can seal, and
 * its key setting has a made-up name. Spread into the stand-in.
 */
export const CAN_SEAL = {
  canSeal: () => true,
  keySetting: "TEST_STAND_IN_KEY",
} as const;
