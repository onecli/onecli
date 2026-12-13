import { v2Page } from "./v2-client";
import type {
  DirectoryPage,
  DirectoryListParams,
  OrgMemberListRow,
} from "./types";

// The members list the identity pickers read, through `GET /v2/members`.
// Admin-only: a plain member gets 403, and the pickers show no people.

/** One `/v2/members` row, as the route returns it. */
interface V2Member {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  createdAt: string;
}

/** `/v2` caps a page at 100 rows. */
const V2_PAGE_MAX = 100;

/** The row the pickers read, in the shape they always had. */
export const toMemberRow = (member: V2Member): OrgMemberListRow => ({
  userId: member.id,
  email: member.email,
  name: member.name,
  role: member.role,
  status: member.status,
  joinedAt: member.createdAt,
});

export const list = async (
  params: DirectoryListParams & { status?: "active" | "suspended" } = {},
): Promise<DirectoryPage<OrgMemberListRow>> => {
  const page = await v2Page<V2Member>("/members", {
    limit: String(Math.min(params.limit ?? V2_PAGE_MAX, V2_PAGE_MAX)),
    cursor: params.cursor,
    status: params.status,
  });
  return { data: page.data.map(toMemberRow), nextCursor: page.nextCursor };
};
