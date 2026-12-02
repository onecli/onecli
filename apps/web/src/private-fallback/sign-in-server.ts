// `@private/sign-in-server` resolves here when this build has no
// `src/private` folder (tsconfig `paths`): the self-hosted session reader.
export { getServerSessionImpl as getHostedSession } from "@/lib/auth/auth-server-onprem";
