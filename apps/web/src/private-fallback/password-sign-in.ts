// `@private/password-sign-in` resolves here when this build has no
// `src/private` folder (tsconfig `paths`): self-hosted sign-in always has a
// password the person can change.
export const showsPasswordSignIn = (): boolean => true;
