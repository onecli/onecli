"use client";

import { useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { useLlmKeyOrder } from "@/hooks/use-llm-key-order";
import { useLlmKeyRests } from "@/hooks/use-llm-key-rests";
import { LlmKeyOrderDialog } from "./llm-key-order-dialog";
import { orderLineNote } from "./llm-key-order-words";

/**
 * The LLM keys tab's "Claude key order" line: the vault's Claude keys in
 * the order agents get them, and Edit order. Shown only when the vault
 * has two or more, as one key has no order. The tab holds its table until
 * the order is read (`VaultServices`), so the line comes with it. Nothing
 * when the read fails: the table below is the page. A resting key says
 * until when; without the rests the line shows the order alone.
 */
export const LlmKeyOrderLine = ({ vaultId }: { vaultId: string }) => {
  const order = useLlmKeyOrder(vaultId);
  const [opened, setOpened] = useState(0);
  const [open, setOpen] = useState(false);
  const claude = order.data?.find((o) => o.provider === "anthropic");
  const { rests } = useLlmKeyRests(
    vaultId,
    (claude?.services.length ?? 0) >= 2,
  );
  if (!claude || claude.services.length < 2) return null;

  return (
    <div className="bg-card flex flex-col gap-3 border px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          Claude key order
          {claude.custom ? null : (
            <span className="text-muted-foreground font-normal">
              {" "}
              (default)
            </span>
          )}
        </p>
        <ol className="text-muted-foreground mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {claude.services.map((service, place) => (
            <li key={service.id} className="min-w-0 wrap-anywhere">
              {place + 1}.{" "}
              <span className="text-foreground">{service.name}</span> (
              {orderLineNote(service, rests.get(service.id)?.until)})
            </li>
          ))}
        </ol>
      </div>
      <Button
        variant="outline"
        className="self-start sm:self-center pointer-coarse:h-11"
        onClick={() => {
          setOpened((n) => n + 1);
          setOpen(true);
        }}
      >
        Edit order
      </Button>
      {opened > 0 ? (
        <LlmKeyOrderDialog
          // A new dialog per opening, so it starts from the order now.
          key={opened}
          vaultId={vaultId}
          order={claude}
          open={open}
          onOpenChange={setOpen}
        />
      ) : null}
    </div>
  );
};
