"use client";

import { useMemo } from "react";
import { Table, TableBody } from "@onecli/ui/components/table";
import { useApps } from "@/hooks/use-apps";
import { useLlmKeyRests } from "@/hooks/use-llm-key-rests";
import type { Service } from "@/lib/api/v2-services";
import { useServicePanel } from "@/lib/screens/services/service-panel-place";
import {
  deleteServiceWarning,
  serviceSections,
  sortedServices,
} from "@/lib/screens/services/service-words";
import { serviceKindTab, type ServiceKindFilter } from "./service-kind-words";
import { ServicesSectionRow } from "./services-section-row";
import { SERVICES_TABLE_CLASS, ServicesTableHead } from "./services-table-head";
import { ServicesTableRow } from "./services-table-row";
import { ServicesTableSkeleton } from "./services-table-skeleton";

export interface ServicesTableProps {
  /** The vault the rows are of. */
  vaultId: string;
  /** The page's rows. `undefined` while the first answer is on its way. */
  services: Service[] | undefined;
  /** The rows are the last answer's, and a new one is loading. */
  stale?: boolean;
  /** The tab that is open, or null for All. */
  kind?: ServiceKindFilter;
  /** The vault's name, for a delete's warning. Null while not known. */
  vaultName?: string | null;
  /** How many agent sessions are live on the vault, for a delete's
   *  warning. Null while not known. */
  sessionCount?: number | null;
  /** The time the unused flag is measured from. Now, unless a test pins it. */
  now?: Date;
}

/**
 * A vault's services. Its columns are what `GET /v2/vaults/{id}/services`
 * returns, in kind order: LLM keys, then apps, then API keys. A page that
 * holds LLM keys and others has a label over each part.
 * Permissions says what agents may do with each, as Read and Write
 * (`PermissionAccess`). In a narrow table the hosts and Manage give way,
 * and the name, Read and Write, and the row's menu stay. A row's links are
 * this page's address with the service's panel added, so the list under it
 * keeps its kind and its page. An app's row shows the app's mark and name,
 * read from the catalogue: the service carries only the app's id. The rows
 * wait for its first read, so an app never shows a key before its mark.
 * The LLM keys' rests are read only when the rows hold an LLM key.
 */
export const ServicesTable = ({
  vaultId,
  services,
  stale = false,
  kind = null,
  vaultName = null,
  sessionCount = null,
  now = new Date(),
}: ServicesTableProps) => {
  const { hrefOf } = useServicePanel();
  const hasApp = services?.some((service) => service.kind === "app") ?? false;
  const apps = useApps({ enabled: hasApp });
  const hasLlmKey =
    services?.some((service) => service.kind === "llm_key") ?? false;
  const { rests } = useLlmKeyRests(vaultId, hasLlmKey);
  const sorted = useMemo(
    () => (services ? serviceSections(sortedServices(services)) : undefined),
    [services],
  );
  // A failed catalogue read is not pending: the rows show, with a key.
  const sections = hasApp && apps.isPending ? undefined : sorted;

  if (sections === undefined)
    return (
      <div aria-busy="true">
        <ServicesTableSkeleton kind={kind} />
        <span className="sr-only">Loading services</span>
      </div>
    );

  const deleteWarning = deleteServiceWarning(vaultName, sessionCount);
  return (
    // No dimming while a new answer loads: faded text would drop under AA.
    <div className={SERVICES_TABLE_CLASS} aria-busy={stale}>
      <Table>
        <ServicesTableHead column={serviceKindTab(kind).column} />
        {sections.map(({ label, services: part }) => (
          // Keyed by the part, labelled or not: its rows, and a dialog open
          // on one, stay when the other part comes or goes.
          <TableBody key={label} className="not-first-of-type:border-t">
            {sections.length > 1 ? <ServicesSectionRow label={label} /> : null}
            {part.map((service) => (
              <ServicesTableRow
                key={service.id}
                service={service}
                apps={apps.data}
                hrefOf={hrefOf}
                rest={rests.get(service.id)}
                deleteWarning={deleteWarning}
                now={now}
              />
            ))}
          </TableBody>
        ))}
      </Table>
    </div>
  );
};
