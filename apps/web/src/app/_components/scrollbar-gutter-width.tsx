"use client";

import { useEffect } from "react";

/** The CSS variable `globals.css` holds a locked page still with. */
const GUTTER_VAR = "--scrollbar-gutter-width";

/**
 * Keeps `--scrollbar-gutter-width` on <html>: the width of the room the
 * page keeps for its scrollbar (`scrollbar-gutter-stable`), 0 where the
 * scrollbar floats over the page. While a menu or a dialog locks the page,
 * `globals.css` gives that room back so an overlay reaches the screen's
 * edge, and holds the page still with a margin of exactly this width. The
 * page's own width says it: the room is the window's width less the
 * page's. Read again whenever the page's width changes, but not while it
 * is locked, when the room is not there to measure. Draws nothing.
 */
export const ScrollbarGutterWidth = () => {
  useEffect(() => {
    const html = document.documentElement;
    const measure = () => {
      if (document.body.hasAttribute("data-scroll-locked")) return;
      const room = window.innerWidth - html.getBoundingClientRect().width;
      html.style.setProperty(GUTTER_VAR, `${Math.max(0, room)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(html);
    return () => observer.disconnect();
  }, []);
  return null;
};
