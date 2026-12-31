"use client";

import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { linkedVaultRead } from "@/hooks/use-vault-link";
import type { QueryKeys } from "@/lib/api/keys";
import {
  connectedAccountOrNull,
  connectSessionOrNull,
} from "@/lib/api/connect-session";
import { addService } from "@/lib/api/v2-agent-sessions";
import {
  sessionInVault,
  type ApproveLinkTarget,
} from "@/lib/dashboard/vault-link";

/** The account a page's own address names, and the app that page is of. */
export interface NamedAccount {
  id: string;
  app: string;
}

export interface ConnectSessionAsk {
  vaultId: string;
  /** The vault's organization, when the page knows it. Left out, the
   *  vault's own lookup finds it. */
  orgId?: string;
  sessionId: string;
  named: NamedAccount | null;
}

/** The vault and the organization it is in, looked up when the page does not
 *  know it. */
const vaultOf = async (
  queryClient: QueryClient,
  queryKeys: QueryKeys,
  { vaultId, orgId }: Pick<ConnectSessionAsk, "vaultId" | "orgId">,
) =>
  orgId
    ? { orgId, vaultId }
    : queryClient.fetchQuery(linkedVaultRead(queryKeys, vaultId));

/**
 * What the API says a page's named account is: null unless it is an account
 * of the page's app, in this vault. The page and its session's offer share
 * this one read, so both name the account or neither does.
 */
const connectedAccountRead = (
  queryClient: QueryClient,
  queryKeys: QueryKeys,
  { vaultId, orgId, named }: Omit<ConnectSessionAsk, "sessionId">,
) =>
  queryOptions({
    queryKey: queryKeys.v2.connectedAccount(vaultId, named?.id ?? null),
    queryFn: async () => {
      if (named === null) return null;
      const vault = await vaultOf(queryClient, queryKeys, { vaultId, orgId });
      if (vault === null) return null;
      const read = await connectedAccountOrNull(named.id, vault.orgId);
      return read?.vaultId === vault.vaultId && read.app === named.app
        ? read
        : null;
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });

/**
 * The agent session whose link opened a connect, for the page the connect
 * ends on. The link's ids are only questions: the session must be one of
 * that vault's, as the API answers the person. Null for anything else, and
 * for a read that failed: the page then ends as it does with no session.
 * That page's address may name no organization, so every read here, and the
 * write below, names it in the call.
 *
 * `named`: after an app's sign-in, the new account is known only by the id
 * in the page's address, and anyone can write an address. An agent could
 * put another service's id there, for a page that says Linear and gives it
 * Gmail. So the API says what the id is, and `account` is null unless it is
 * an account of the page's own app, in this vault.
 *
 * The answer goes with the page (`gcTime: 0`): a person who comes back to
 * it may have changed the session in between, and is told what is so now.
 */
export const useConnectSession = ({
  vaultId,
  orgId,
  sessionId,
  named,
}: ConnectSessionAsk) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: queryKeys.v2.connectSession(
      vaultId,
      sessionId,
      named?.id ?? null,
    ),
    queryFn: async () => {
      const vault = await vaultOf(queryClient, queryKeys, { vaultId, orgId });
      if (vault === null) return null;
      const [target, account] = await Promise.all([
        sessionInVault(vault, sessionId, connectSessionOrNull),
        named === null
          ? null
          : queryClient.fetchQuery(
              connectedAccountRead(queryClient, queryKeys, {
                vaultId,
                orgId,
                named,
              }),
            ),
      ]);
      return target === null ? null : { target, account };
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
};

/**
 * The account a page's own address names, for the page itself to say. As for
 * `useConnectSession`, the address is only a question. Nothing is asked
 * while `named` is null.
 */
export const useConnectedAccount = (
  ask: Omit<ConnectSessionAsk, "sessionId">,
) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useQuery({
    ...connectedAccountRead(queryClient, queryKeys, ask),
    enabled: ask.named !== null,
    refetchOnWindowFocus: false,
  });
};

/**
 * Lets that session use one more service of its vault: the person's click
 * on the page a connect ends on, never something the page does by itself.
 * The organization's session reads go stale after it, so the dashboard
 * opened from here shows the session with the service. A refusal shows on
 * the page.
 */
export const useLetSessionUse = ({ orgId, sessionId }: ApproveLinkTarget) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (serviceId) => addService(sessionId, serviceId, orgId),
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.agentSessions.root(orgId),
      }),
  });
};
