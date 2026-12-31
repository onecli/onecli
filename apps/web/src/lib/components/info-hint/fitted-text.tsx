"use client";

import { useLayoutEffect, useRef } from "react";

/**
 * A note's words, as wide as their longest line. A box that wraps keeps
 * the width it was offered, leaving a blank band at the end of its lines:
 * this measures the lines as laid out and narrows the words to them. It
 * measures again when the window's width changes, so the words never keep
 * a width the note no longer has.
 */
export const FittedText = ({ children }: React.PropsWithChildren) => {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof document.createRange !== "function") return;
    const fit = () => {
      el.style.width = "";
      const range = document.createRange();
      range.selectNodeContents(el);
      const rects = Array.from(range.getClientRects?.() ?? []);
      if (rects.length < 2) return;
      const left = Math.min(...rects.map((r) => r.left));
      const right = Math.max(...rects.map((r) => r.right));
      el.style.width = `${Math.ceil(right - left)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [children]);
  return (
    <span ref={ref} className="block">
      {children}
    </span>
  );
};
