"use client";

import { useId } from "react";
import type { Machine } from "@/lib/api/v2-machines";
import { machinePath } from "@/lib/navigation";
import {
  MACHINE_SECTION_WORDS,
  machineSessionsWords,
} from "@/lib/screens/machines/machine-words";
import { SessionList } from "@/lib/screens/sessions/session-list";
import type { SessionListPlace } from "@/lib/screens/sessions/session-words";

export interface MachineSessionsProps {
  orgId: string;
  machine: Pick<Machine, "id" | "paused" | "authKeyCount">;
  /** The vault the machine belongs to. */
  vaultId: string;
  /** Where the list stands (all or active, the search, the page), read
   *  from the address by the page, which starts the same read. */
  place: SessionListPlace;
}

/**
 * The agent sessions a machine started: the vault's own list, narrowed
 * to this machine. Its place is in the URL. A session is started by what
 * holds an auth key, not here, so the list has no New agent session, and
 * it says "this machine" where the vault's list says "this vault".
 */
export const MachineSessions = ({
  orgId,
  machine,
  vaultId,
  place,
}: MachineSessionsProps) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-base font-medium">
        {MACHINE_SECTION_WORDS.sessions}
      </h2>
      <SessionList
        orgId={orgId}
        vaultId={vaultId}
        identityId={machine.id}
        place={place}
        hrefOf={(next) =>
          machinePath(orgId, vaultId, machine.id, {
            status: next.state === "live" ? "live" : null,
            q: next.q,
            cursor: next.cursor,
          })
        }
        words={machineSessionsWords(machine)}
      />
    </section>
  );
};
