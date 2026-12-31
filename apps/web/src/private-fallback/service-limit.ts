// `@private/service-limit` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). This build sets no limit on what
// a service reaches, so the Permissions tab shows its levels alone.
import type { Service } from "@/lib/api/v2-services";

export interface ServiceLimitProps {
  service: Pick<Service, "id" | "app">;
}

export const ServiceLimit = (props: ServiceLimitProps) => {
  void props;
  return null;
};
