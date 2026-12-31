"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ConnectLayout } from "@/app/(connect)/app-connect/_components/connect-layout";
import { useCreateService } from "@/hooks/use-services";
import { useVault } from "@/hooks/use-vaults";
import type { NewKey, Service } from "@/lib/api/v2-services";
import { offeredService } from "@/lib/connect/asking-session";
import { ConnectDone } from "@/lib/connect/connect-done";
import { vaultPath } from "@/lib/navigation";
import { addServiceProblem } from "@/lib/screens/add-service/add-service-words";
import { ApiKeyForm } from "@/lib/screens/add-service/api-key-form";
import { useAddAttempt } from "@/lib/screens/add-service/use-add-attempt";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { HostKeySkeleton } from "./host-key-skeleton";
import { hostKeyTitle } from "./host-key-title";

export interface HostKeyConnectProps {
  orgId: string;
  vaultId: string;
  /** The host the link names: it only fills the form's field. */
  host: string;
  /** The agent session the link names, or null: only a question to the
   *  API, asked where the connect ends. */
  sessionId: string | null;
}

/** `?add=<host>`: the custom key form, the host filled in, then done. */
export const HostKeyConnect = ({
  orgId,
  vaultId,
  host,
  sessionId,
}: HostKeyConnectProps) => {
  const router = useRouter();
  const vault = useVault(vaultId);
  // The done screen says it: no toast over it.
  const createService = useCreateService({ quiet: true });
  const send = useAddAttempt(() => undefined);
  const [made, setMade] = useState<Service | null>(null);

  if (vault.isError) return <ScreenNotFound />;
  if (!vault.data) return <HostKeySkeleton host={host} />;
  const { id, name } = vault.data;

  const add = (key: NewKey) =>
    void send([id, key], (idempotencyKey) =>
      createService.mutateAsync({
        vaultId: id,
        vaultName: name,
        key,
        idempotencyKey,
      }),
    ).then((service) => {
      if (!service) return;
      // It holds the key that was sent. It is not needed any more.
      createService.reset();
      setMade(service);
    });

  return (
    <ConnectLayout
      appName={host}
      variant={made ? "success" : "default"}
      title={
        made
          ? sessionId !== null
            ? `${made.name} is connected`
            : undefined
          : hostKeyTitle(host)
      }
    >
      {made ? (
        <ConnectDone
          name={made.name}
          vault={{ id, name }}
          orgId={orgId}
          session={
            sessionId !== null
              ? {
                  id: sessionId,
                  may: { services: [offeredService(made, made.name)] },
                }
              : undefined
          }
        />
      ) : (
        <div className="pt-4">
          <ApiKeyForm
            vaultId={id}
            pending={createService.isPending}
            problem={
              createService.isError
                ? addServiceProblem(createService.error)
                : null
            }
            onSubmit={add}
            onEdit={() => {
              if (createService.isError) createService.reset();
            }}
            onCancel={() => router.push(vaultPath(orgId, id))}
            initialHost={host}
          />
        </div>
      )}
    </ConnectLayout>
  );
};
