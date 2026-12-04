import { useId } from "react";

/** A titled part of the page, Connected to vaults: its heading, then what
 *  it holds. The page and its placeholder share it. */
export const AgentsSection = ({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) => {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-base font-medium">
        {title}
      </h2>
      {children}
    </section>
  );
};
