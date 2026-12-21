import type { Metadata } from "next";

const NAME = "OneCLI";
/** The title of the plain address's card (`app/page.tsx`), as on onecli.sh. */
export const SITE_TITLE = "OneCLI - The Vault for AI Agents";
const DESCRIPTION =
  "OneCLI is the credential vault and gateway for sandboxed AI agents. Each agent gets the access its job needs and never sees a secret.";

/**
 * The card a chat app or social site draws for a pasted dashboard link
 * (WhatsApp, Slack, LinkedIn, X, ...). `public/og.png` is 1200 x 630 with
 * the `>>` mark alone in its middle: a chat app may shrink it to a small
 * square, where a word would be too small to read, and the card's title
 * already names OneCLI.
 */
export const PREVIEW_IMAGE = {
  url: "/og.png",
  width: 1200,
  height: 630,
  alt: NAME,
} as const;

/**
 * The root layout's metadata. `appOrigin` is the deployment's own dashboard
 * address, read per request: a link preview needs the image as a full URL,
 * and a prebuilt image cannot know where it is served.
 *
 * The card's words are the page's own: Open Graph and X carry no title or
 * description here, so Next gives them the page's `title` (with the
 * template) and `description`. A page sets only those two (the words of
 * the links a person is sent are in `lib/link-previews.ts`), never an
 * `openGraph` or `twitter` of its own: one replaces this one whole, and
 * the card loses its image.
 */
export const siteMetadata = (appOrigin: string): Metadata => ({
  metadataBase: new URL(appOrigin),
  title: {
    default: NAME,
    template: `%s - ${NAME}`,
  },
  description: DESCRIPTION,
  icons: {
    icon: "/favicon.svg",
  },
  openGraph: {
    type: "website",
    siteName: NAME,
    images: [PREVIEW_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    images: [PREVIEW_IMAGE],
  },
});
