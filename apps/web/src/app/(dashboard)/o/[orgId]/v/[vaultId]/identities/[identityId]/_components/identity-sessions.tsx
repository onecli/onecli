"use client";

import { useId } from "react";
import type { Identity } from "@/lib/api/v2-identities";
import { identityPath } from "@/lib/navigation";
import {
  IDENTITY_SECTION_WORDS,
  identitySessionsWords,
} from "@/lib/screens/identities/identity-words";
import {
  SessionList,
  type SessionListPlace,
} from "@/lib/screens/sessions/session-list";

export interface IdentitySessionsProps {
  orgId: string;
  identity: Pick<Identity, "id" | "paused" | "authKeyCount">;
  /** The vault the identity belongs to. */
  vaultId: string;
  /** Where the list stands (Live or Ended, the search, the page), read
   *  from the address by the page, which starts the same read. */
  place: SessionListPlace;
}

/**
 * The agent sessions an identity started: the vault's own list, narrowed
 * to this identity. Its place is in the URL. A session is started by what
 * holds an auth key, not here, so the list has no New agent session and
 * no Start again, and it says "this identity" where the vault's list says
 * "this vault".
 */
export const IdentitySessions = ({
  orgId,
  identity,
  vaultId,
  place,
}: IdentitySessionsProps) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-base font-medium">
        {IDENTITY_SECTION_WORDS.sessions}
      </h2>
      <SessionList
        orgId={orgId}
        vaultId={vaultId}
        identityId={identity.id}
        place={place}
        hrefOf={(next) =>
          identityPath(orgId, vaultId, identity.id, {
            status: next.state === "ended" ? "ended" : null,
            q: next.q,
            cursor: next.cursor,
          })
        }
        words={identitySessionsWords(identity)}
      />
    </section>
  );
};
