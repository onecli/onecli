import { ConnectLayout } from "@/app/(connect)/app-connect/_components/connect-layout";
import { ApiKeyFormSkeleton } from "@/lib/screens/add-service/api-key-form-skeleton";
import { hostKeyTitle } from "./host-key-title";

export interface HostKeySkeletonProps {
  /** The host the link names. */
  host: string;
}

/** A host's connect link while its vault is read. The address says what the
 *  page is, so its title is there already and only the form is held. */
export const HostKeySkeleton = ({ host }: HostKeySkeletonProps) => (
  <ConnectLayout appName={host} title={hostKeyTitle(host)}>
    <div aria-busy="true" className="pt-4">
      <span className="sr-only">Loading</span>
      <ApiKeyFormSkeleton />
    </div>
  </ConnectLayout>
);
