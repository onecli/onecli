import { ORG_PATH_RE } from "@/lib/navigation";

export const extractOrgId = (pathname: string): string | undefined =>
  pathname.match(ORG_PATH_RE)?.[1];
