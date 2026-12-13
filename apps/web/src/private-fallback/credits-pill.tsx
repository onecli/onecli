// `@private/credits-pill` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). A self-hosted dashboard has no credits: the top
// bar draws no pill and leaves no hole.
export const CreditsPill = (): null => null;
