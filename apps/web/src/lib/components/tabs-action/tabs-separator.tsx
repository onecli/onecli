"use client";

import { useLayoutEffect, useRef } from "react";
import { TABS_ACTION_SEPARATOR_CLASS } from "../tabs-action-classes";

/** Whether the place beside the tabs is on their line: it starts past the
 *  tabs' end. On a line of its own it starts at the row's start, under
 *  them. With no tabs drawn there is nothing to stand apart from. */
const sharesTabsLine = (place: Element) => {
  const tabs = place.parentElement?.firstElementChild;
  if (!tabs || tabs === place || !tabs.firstElementChild) return false;
  return (
    place.getBoundingClientRect().left >= tabs.getBoundingClientRect().right
  );
};

/**
 * The separator between the tabs and what is beside them: a short upright
 * hairline in the room between the two, for the eye only. Drawn while they
 * share a line. Where the row wraps (a narrow window, the sidebar open),
 * what is beside the tabs starts a line of its own, and a separator there
 * would stand before nothing.
 *
 * Which it is depends on the row's width, the tabs' and the controls'
 * (`TABS_ACTION_ROW_CLASS`), so it reads the row before the first paint and
 * again whenever the row or a part of it changes size, and says so in
 * `data-line`. Its class draws it from that, and before anything is read
 * (the server's page, a loading screen before its script) from the
 * window's width. Out of the flow, it moves nothing either way.
 */
export const TabsSeparator = () => {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const separator = ref.current;
    const place = separator?.parentElement;
    const row = place?.parentElement;
    if (!separator || !place || !row) return;
    const read = () => {
      separator.dataset.line = sharesTabsLine(place) ? "shared" : "own";
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(row);
    for (const part of row.children) observer.observe(part);
    return () => observer.disconnect();
  }, []);
  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-slot="tabs-separator"
      className={TABS_ACTION_SEPARATOR_CLASS}
    />
  );
};
