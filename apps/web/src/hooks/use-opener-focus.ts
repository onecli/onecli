"use client";

import { useEffect, useRef } from "react";
import { giveFocusBack } from "@/lib/focus-back";

/** What a press lands on that can take the keyboard back. */
const CONTROL = 'a[href], button, [role="menuitem"], [tabindex]';

/** How long after a press its control still counts as what opened a
 *  sheet: the sheet opens on the address the press moved to, a moment
 *  later. */
const PRESS_WINDOW_MS = 1000;

/**
 * The control that stands for `element` once a sheet opens. A line of a
 * menu leaves with its menu: the menu's button stands for it, as the menu
 * itself gives the keyboard back to that button when it closes.
 */
const openerOf = (element: Element | null): HTMLElement | null => {
  const menu = element?.closest('[role="menu"]');
  const button = menu?.getAttribute("aria-labelledby");
  const opener = button ? document.getElementById(button) : element;
  return opener instanceof HTMLElement && opener !== document.body
    ? opener
    : null;
};

/**
 * The keyboard's way back for a sheet that a link opens, a panel whose
 * place is the page's address (`?open=`): it has no trigger of its own to
 * return to. Spread the answer on its `SheetContent`: as the sheet opens
 * it keeps what opened it (a row's name, Manage, a menu's line), and when
 * it closes, by Escape, Close or Back, it puts the keyboard back there.
 * Opened from an address typed or pasted, it keeps nothing and leaves the
 * keyboard where the sheet does.
 *
 * What opened it is where the keyboard is as it opens or, when that has
 * already gone (a menu whose line was pressed closes in the same moment,
 * and takes the keyboard with it), the control pressed just before.
 */
export const useOpenerFocus = () => {
  const opener = useRef<HTMLElement | null>(null);
  const pressed = useRef<{ control: HTMLElement; at: number } | null>(null);
  useEffect(() => {
    const note = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null;
      const control = openerOf(target?.closest(CONTROL) ?? null);
      pressed.current = control ? { control, at: performance.now() } : null;
    };
    document.addEventListener("pointerdown", note, true);
    document.addEventListener("keydown", note, true);
    return () => {
      document.removeEventListener("pointerdown", note, true);
      document.removeEventListener("keydown", note, true);
    };
  }, []);
  return {
    onOpenAutoFocus: () => {
      const press = pressed.current;
      const recent =
        press !== null && performance.now() - press.at < PRESS_WINDOW_MS
          ? press.control
          : null;
      opener.current = openerOf(document.activeElement) ?? recent;
    },
    onCloseAutoFocus: (event: Event) => giveFocusBack(event, opener.current),
  };
};
