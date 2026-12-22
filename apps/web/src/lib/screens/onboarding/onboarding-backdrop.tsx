/** The double chevron of the OneCLI mark, drawn twice behind the card. */
const Chevrons = ({ className }: { className: string }) => (
  <svg
    viewBox="0 0 72 52"
    fill="none"
    stroke="currentColor"
    strokeWidth="9"
    className={className}
  >
    <path d="M5 4L37 26L5 48" />
    <path d="M35 4L67 26L35 48" />
  </svg>
);

/**
 * What sits behind an onboarding card: two faint marks, one in each far
 * corner. Decoration only, so it is hidden from assistive tech and takes no
 * clicks.
 */
export const OnboardingBackdrop = () => (
  <div
    aria-hidden="true"
    className="text-brand-ink pointer-events-none fixed inset-0 z-0 overflow-hidden"
  >
    <Chevrons className="absolute -right-[6vw] -bottom-[14vh] h-auto w-[min(62vw,980px)] opacity-10" />
    <Chevrons className="absolute -top-[17vh] -left-[11vw] h-auto w-[min(40vw,640px)] opacity-[0.07]" />
  </div>
);
