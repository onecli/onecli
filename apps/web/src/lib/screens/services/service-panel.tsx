"use client";

import { useState } from "react";
import { Sheet, SheetContent } from "@onecli/ui/components/sheet";
import { useOpenerFocus } from "@/hooks/use-opener-focus";
import { useServicePanel } from "./service-panel-place";
import { ServicePanelBody } from "./service-panel-body";

export interface ServicePanelProps {
  orgId: string;
  /** The vault whose Services the panel is over. */
  vaultId: string;
}

/**
 * One service of a vault, in a panel over the vault's Services: its name,
 * its kind and what agents may do with it, its menu (Rename, Reconnect for
 * an app, Delete), then two tabs. Details: what it is, the agent sessions
 * that list it, and its advanced setting. Permissions: what agents may do
 * with it. A service the API will not answer for (deleted, moved out of
 * reach, or not the person's) is "not found", whichever. The panel's place
 * is the page's address (`?open=`), so Back closes it and a link opens it,
 * and the list under it keeps its kind and page. Closed, it gives the
 * keyboard back to what opened it.
 */
export const ServicePanel = ({ orgId, vaultId }: ServicePanelProps) => {
  const { serviceId, tab, reconnectAsked, showTab, close, leave } =
    useServicePanel();
  const focus = useOpenerFocus();
  // The service stays while the panel slides out.
  const [shown, setShown] = useState(serviceId);
  if (serviceId !== null && serviceId !== shown) setShown(serviceId);
  return (
    <Sheet
      open={serviceId !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetContent
        aria-describedby={undefined}
        className="w-full gap-0 sm:max-w-[672px]"
        {...focus}
      >
        {shown ? (
          <ServicePanelBody
            key={shown}
            orgId={orgId}
            vaultId={vaultId}
            serviceId={shown}
            tab={tab}
            reconnectAsked={reconnectAsked}
            onTab={showTab}
            onClose={close}
            onGone={leave}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
};
