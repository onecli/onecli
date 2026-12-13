/** Every colour role of the theme, with both values, for the token swatches.
 *  Kept in step with `packages/ui/src/styles/globals.css`. */
export interface ColorToken {
  name: string;
  light: string;
  dark: string;
  use: string;
}

export const COLOR_GROUPS: { title: string; tokens: ColorToken[] }[] = [
  {
    title: "Surfaces",
    tokens: [
      { name: "background", light: "#fcfcfa", dark: "#111412", use: "page" },
      { name: "card", light: "#ffffff", dark: "#181c19", use: "panels" },
      { name: "popover", light: "#ffffff", dark: "#181c19", use: "menus" },
      { name: "muted", light: "#f3f2ed", dark: "#202521", use: "sunk, tabs" },
      {
        name: "muted-strong",
        light: "#dcd9ce",
        dark: "#2c332d",
        use: "meter track",
      },
      { name: "canvas", light: "#f3f2ed", dark: "#0d100e", use: "app frame" },
      {
        name: "sidebar-accent",
        light: "#f1f0ea",
        dark: "#1c211d",
        use: "nav hover",
      },
      {
        name: "overlay",
        light: "rgb(27 42 32 / .38)",
        dark: "rgb(0 0 0 / .6)",
        use: "backdrop",
      },
    ],
  },
  {
    title: "Lines",
    tokens: [
      { name: "border", light: "#e7e5dd", dark: "#283029", use: "default" },
      { name: "border-soft", light: "#f0eee8", dark: "#1f2520", use: "rows" },
      {
        name: "border-strong",
        light: "#d4d1c6",
        dark: "#3a443c",
        use: "hover",
      },
      { name: "input", light: "#949186", dark: "#5f6b60", use: "fields" },
      { name: "ring", light: "#0b5530", dark: "#56d18d", use: "focus" },
    ],
  },
  {
    title: "Text",
    tokens: [
      { name: "foreground", light: "#161d18", dark: "#e9ede9", use: "body" },
      {
        name: "muted-foreground",
        light: "#525b53",
        dark: "#98a398",
        use: "secondary",
      },
      {
        name: "sidebar-foreground",
        light: "#3a433c",
        dark: "#a3aea3",
        use: "nav, icons",
      },
      {
        name: "faint-foreground",
        light: "#72766f",
        dark: "#7d857e",
        use: "hints",
      },
    ],
  },
  {
    title: "Brand",
    tokens: [
      { name: "primary", light: "#0b5530", dark: "#15803d", use: "fills" },
      {
        name: "primary-hover",
        light: "#083f23",
        dark: "#1a9448",
        use: "fill hover",
      },
      { name: "brand", light: "#0b5530", dark: "#15803d", use: "= primary" },
      { name: "brand-ink", light: "#0b5530", dark: "#56d18d", use: "links" },
      { name: "brand-wash", light: "#e2f4e7", dark: "#16301f", use: "tint" },
      { name: "vault-navy", light: "#23406b", dark: "#436eb0", use: "tile" },
      { name: "vault-steel", light: "#3b6d8a", dark: "#3c7393", use: "tile" },
      { name: "vault-plum", light: "#7a4f85", dark: "#8e5a9c", use: "tile" },
      { name: "vault-wine", light: "#6e3345", dark: "#ae4e6a", use: "tile" },
      { name: "vault-clay", light: "#8f4e36", dark: "#a4593e", use: "tile" },
      { name: "vault-ink", light: "#3f4556", dark: "#656d86", use: "tile" },
    ],
  },
  {
    title: "Permission",
    tokens: [
      { name: "allow", light: "#0e7d3f", dark: "#35c477", use: "allowed" },
      { name: "allow-wash", light: "#e2f4e7", dark: "#16301f", use: "tint" },
      { name: "ask", light: "#f5b21a", dark: "#f5b21a", use: "approval" },
      {
        name: "ask-foreground",
        light: "#8a5200",
        dark: "#f2c24f",
        use: "ask text",
      },
      { name: "ask-wash", light: "#fcefcf", dark: "#3a2d0c", use: "tint" },
      { name: "ask-border", light: "#f1dca6", dark: "#5a4614", use: "edge" },
      {
        name: "destructive",
        light: "#c34236",
        dark: "#f0675a",
        use: "never, delete",
      },
      {
        name: "destructive-foreground",
        light: "#b3261e",
        dark: "#ff8d80",
        use: "red text",
      },
      {
        name: "destructive-fill",
        light: "#bb3f33",
        dark: "#c34236",
        use: "Delete button",
      },
      {
        name: "destructive-wash",
        light: "#fbe5e1",
        dark: "#3a1a16",
        use: "tint",
      },
      { name: "key", light: "#8e6300", dark: "#e2b84a", use: "API key" },
      { name: "key-wash", light: "#f7ecc6", dark: "#3a300f", use: "tint" },
    ],
  },
  {
    title: "Command block",
    tokens: [
      { name: "code", light: "#04261a", dark: "#0a1a12", use: "block" },
      {
        name: "code-foreground",
        light: "#ecf8f0",
        dark: "#ecf8f0",
        use: "text",
      },
      { name: "code-accent", light: "#3fdc7e", dark: "#3fdc7e", use: "$" },
    ],
  },
  {
    title: "Avatars and charts",
    tokens: [
      { name: "avatar-1", light: "#b4512f", dark: "#b4512f", use: "person" },
      { name: "avatar-2", light: "#2f6fde", dark: "#2f6fde", use: "person" },
      { name: "avatar-3", light: "#7a4bc2", dark: "#7a4bc2", use: "person" },
      { name: "avatar-4", light: "#0e8f8a", dark: "#0e8f8a", use: "person" },
      { name: "avatar-5", light: "#1d4f7a", dark: "#1d4f7a", use: "vault" },
      { name: "member-1", light: "#2f7a57", dark: "#2f7a57", use: "member" },
      { name: "member-2", light: "#3b6d8a", dark: "#3b6d8a", use: "member" },
      { name: "member-3", light: "#62764a", dark: "#62764a", use: "member" },
      { name: "member-4", light: "#7a6a3b", dark: "#7a6a3b", use: "member" },
      { name: "chart-1", light: "= allow", dark: "= allow", use: "allowed" },
      { name: "chart-2", light: "= ask", dark: "= ask", use: "asked" },
      {
        name: "chart-3",
        light: "= destructive",
        dark: "= destructive",
        use: "blocked",
      },
    ],
  },
];

export const RADII = [
  { name: "rounded-none", value: "0", className: "rounded-none" },
  { name: "rounded-sm", value: "0", className: "rounded-sm" },
  { name: "rounded-md", value: "0", className: "rounded-md" },
  { name: "rounded-lg", value: "0", className: "rounded-lg" },
  { name: "rounded-xl", value: "0", className: "rounded-xl" },
  {
    name: "rounded-full",
    value: "50% (round by nature only)",
    className: "rounded-full",
  },
] as const;

export const TYPE_SIZES = [
  { name: "text-xs", value: "12 / 16", className: "text-xs" },
  { name: "text-sm (body)", value: "14 / 20", className: "text-sm" },
  { name: "text-base", value: "16 / 24", className: "text-base" },
  { name: "text-lg", value: "18 / 28", className: "text-lg" },
  { name: "text-xl", value: "20 / 28", className: "text-xl" },
  { name: "text-2xl", value: "24 / 32", className: "text-2xl" },
  { name: "text-3xl", value: "30 / 36", className: "text-3xl" },
] as const;
