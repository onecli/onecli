"use client";

import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { vaultPath } from "@/lib/navigation";
import {
  SERVICE_KIND_TABS,
  serviceKindTab,
  type ServiceKindFilter,
} from "./service-kind-words";

export interface ServiceKindTabsProps {
  orgId: string;
  vaultId: string;
  kind: ServiceKindFilter;
  /** `?source=`: kept as the kind changes. */
  source?: string | null;
}

/**
 * All | Apps | API keys | LLM keys over a vault's Services. Links, not
 * tabs: the kind is in the address (`?kind=`), like the list's page, so a
 * reload and a shared link show the same rows. A pick moves the address
 * in place, with no server render, and opens the kind's first page.
 */
export const ServiceKindTabs = ({
  orgId,
  vaultId,
  kind,
  source = null,
}: ServiceKindTabsProps) => (
  <SlidingNav
    label="Kinds of service"
    className="w-full"
    current={serviceKindTab(kind).key}
    inPlace
    links={SERVICE_KIND_TABS.map((tab) => ({
      key: tab.key,
      label: tab.label,
      href: vaultPath(orgId, vaultId, "services", { kind: tab.kind, source }),
    }))}
  />
);
