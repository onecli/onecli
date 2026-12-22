/**
 * Names the organization of one call (`X-Organization-Id`), for a caller
 * that knows it itself and does not leave it to the address the person is
 * on.
 *
 * An empty id is never sent. The API reads an empty organization as none
 * named and answers for the person's default one, so a read would answer,
 * and a write would land, where the screen did not show. It throws
 * instead, before any request is made.
 */
export const inOrganization = (
  organizationId: string,
): { headers: { "X-Organization-Id": string } } => {
  if (organizationId.trim() === "")
    throw new Error("No organization to ask in.");
  return { headers: { "X-Organization-Id": organizationId } };
};
