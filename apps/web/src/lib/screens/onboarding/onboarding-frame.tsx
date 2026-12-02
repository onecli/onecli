import type { ReactNode } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { OnboardingBackdrop } from "./onboarding-backdrop";
import { BrandWordmark } from "@/lib/components/brand-wordmark";

export interface OnboardingFrameProps {
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  /**
   * Where the word mark goes. `card`: at the top of the card, for the
   * screens a visitor sees before they have an account. `bar`: in the top
   * bar, once they are in.
   */
  brand?: "card" | "bar";
  /** Drawn above the title, in place of the mark, for a result. */
  icon?: ReactNode;
  /** The right end of the top bar, for a way out such as "Skip for now". */
  barAction?: ReactNode;
  /** A wider card, for the step that shows a prompt to copy. */
  wide?: boolean;
}

/**
 * The full page that creating an account and the first-run steps share: a
 * quiet page, a top bar, and one card in a green frame. Signing in,
 * forgetting a password and resetting one keep their own screen.
 *
 * The root is the page's `main` landmark and the title its `h1`: these
 * pages draw outside the dashboard, so nothing else gives a screen reader
 * either.
 */
export const OnboardingFrame = ({
  title,
  subtitle,
  children,
  brand = "card",
  icon,
  barAction,
  wide = false,
}: OnboardingFrameProps) => (
  <main
    data-onboarding-frame=""
    className="bg-muted text-foreground relative flex min-h-svh flex-col text-sm"
  >
    <OnboardingBackdrop />

    <div className="relative z-10 flex h-[76px] flex-none items-center justify-between px-7">
      {brand === "bar" ? <BrandWordmark width={104} preload /> : <span />}
      {barAction ?? <span />}
    </div>

    <div className="relative z-10 grid flex-1 place-items-center px-5 pt-2 pb-[76px]">
      <div
        data-onboarding-column=""
        className={cn("w-full", wide ? "max-w-[556px]" : "max-w-[432px]")}
      >
        <div className="bg-brand rounded-none p-3.5 shadow-[0_18px_50px_-24px_rgba(11,60,35,0.55)]">
          <div className="bg-card text-card-foreground rounded-lg px-[26px] pt-7 pb-6">
            {brand === "card" && !icon ? (
              <div className="mb-[22px] flex justify-center">
                <BrandWordmark preload />
              </div>
            ) : null}
            {icon ? (
              <div className="bg-brand-wash text-brand-ink mx-auto mb-4 grid size-11 place-items-center rounded-none [&_svg]:size-5">
                {icon}
              </div>
            ) : null}
            <h1 className="text-center text-xl font-semibold tracking-tight">
              {title}
            </h1>
            {subtitle ? (
              <div className="text-muted-foreground mt-1.5 text-center">
                {subtitle}
              </div>
            ) : null}
            <div className="mt-5">{children}</div>
          </div>
        </div>
      </div>
    </div>
  </main>
);
