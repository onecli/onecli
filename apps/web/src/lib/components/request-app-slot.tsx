"use client";

import {
  inAppRequests,
  RequestAppSlot as InAppRequestSlot,
} from "@private/request-app";
import { LocalRequestAppSlot } from "@/lib/components/request-app-slot-local";

/**
 * Edition dispatcher for the "Request an app" slot, rendered in the Apps grid
 * and at the end of an agent's Connect-an-app picker: cloud opens an in-app
 * dialog that collects the request, emails the user an acknowledgment via
 * Resend, and pings Discord; other editions link to the onecli/onecli GitHub
 * issue form instead (the Resend/Discord plumbing isn't configured there, so
 * the in-app promise would be false). Both arms pre-fill `initialName`, the
 * app the user searched for.
 *
 * Accepts optional controlled props so the parent can open the dialog
 * programmatically (e.g., via `?request=` URL param from the gateway).
 * The non-cloud arm ignores them — it has no dialog.
 */

export interface RequestAppSlotProps {
  requestOpen?: boolean;
  onRequestOpenChange?: (open: boolean) => void;
  initialName?: string;
  initialUrl?: string;
}

export const RequestAppSlot = (props: RequestAppSlotProps = {}) =>
  inAppRequests() ? (
    <InAppRequestSlot {...props} />
  ) : (
    <LocalRequestAppSlot {...props} />
  );
