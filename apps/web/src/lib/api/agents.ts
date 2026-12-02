import { apiGet, apiDelete, refusal } from "./client";
import { apiUpload } from "@/lib/api-fetch";
import type { AgentDetail } from "./types";

// Encoded: the id can arrive DECODED from the URL (`useParams`), and an
// unencoded crafted segment would URL-normalize the request onto a different
// /v1 path under the caller's credentials.
export const get = (agentId: string) =>
  apiGet<AgentDetail>(`/v1/agents/${encodeURIComponent(agentId)}`);

/**
 * PUT the avatar as a raw binary body (the repo has no multipart anywhere).
 * The server verifies the format by magic bytes; the Content-Type here is
 * advisory only.
 */
export const uploadImage = async (
  agentId: string,
  file: Blob,
): Promise<{ imageUrl: string }> => {
  const res = await apiUpload(
    `/v1/agents/${encodeURIComponent(agentId)}/image`,
    file,
    { contentType: file.type },
  );
  if (!res.ok) throw await refusal(res);
  return res.json();
};

export const deleteImage = (agentId: string) =>
  apiDelete(`/v1/agents/${encodeURIComponent(agentId)}/image`);
