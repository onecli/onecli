// `@private/scope-editor` resolves here when this build has no `src/private`
// folder (tsconfig `paths`): no scope editor, the locked hint shows instead.
export const scopeEditor = (): boolean => false;
