import { worksOn } from "./service-words";

/** The hosts a service works on, in one short chip for a list's row. */
export const WorksOnChip = ({ hosts }: { hosts: string[] }) => (
  <span
    className="bg-muted inline-block max-w-full truncate rounded-none px-1.5 py-0.5 align-middle font-mono text-xs"
    title={worksOn(hosts)}
  >
    {worksOn(hosts)}
  </span>
);
