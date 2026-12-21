/**
 * A finger needs 44px. On a touch screen a sidebar row or a button that
 * stands among other controls grows to that real size, since an unseen
 * reach (`touch-reach`) would lie over its neighbours and take their taps.
 * A mouse keeps the size it is drawn at.
 */
export const TOUCH_ROW_CLASS = "pointer-coarse:h-11";

/** An icon button among other controls: 44x44 on a touch screen. */
export const TOUCH_ICON_CLASS = "pointer-coarse:size-11";
