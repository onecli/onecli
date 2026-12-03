import { useId } from "react";

/** The line under the page's title, on the page and its placeholder. */
export const AGENTS_DESCRIPTION =
  "Sign in one agent, and it runs OneCLI for you. Every other agent connects to a vault and can only use what is in it.";

/** One of the page's two parts, Your agent and Connected to vaults: its
 *  heading, then what it holds. The page and its placeholder share it. */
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
