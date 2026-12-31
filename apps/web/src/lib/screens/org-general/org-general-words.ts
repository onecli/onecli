/** Settings > General's line, shared by the tab and its skeleton: the
 *  logo is named where the build has logos, and the owner deletes the
 *  organization where anyone else leaves it. */
export const orgGeneralLine = (logos: boolean, isOwner: boolean): string => {
  const ending = isOwner ? "deleting it" : "leaving it";
  return logos
    ? `The organization's name, its logo, and ${ending}.`
    : `The organization's name, and ${ending}.`;
};

/** The name card's line for the owner, who may rename. */
export const ORG_NAME_LINE = "What people see in the organization menu.";
