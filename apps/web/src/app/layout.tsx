import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import localFont from "next/font/local";
import { Inter } from "next/font/google";
import { headers } from "next/headers";
import "@onecli/ui/globals.css";
import "./globals.css";
import { AuthProvider } from "@/providers/auth-provider";
import { pinnedOrigins } from "@private/browser-auth";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import {
  apiOrigin,
  appOrigin,
  gatewayHttpOrigin,
} from "@onecli/api/lib/public-origins";
import { QueryProvider } from "@/providers/query-provider";
import { ThemeProvider } from "@/providers/theme-provider";
import { Toaster } from "@onecli/ui/components/sonner";
import { NavigationProgress } from "@/lib/navigation-progress/navigation-progress";
import { siteMetadata } from "@/lib/site-metadata";
import { ScrollbarGutterWidth } from "./_components/scrollbar-gutter-width";
import { ThemeColorSync } from "./_components/theme-color-sync";

// Inter, as on onecli.sh, for the whole interface.
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
});

// The API/gateway origins are runtime decisions (env-derived), not build-time
// ones — the same prebuilt image serves any deployment. force-dynamic ensures
// the layout re-renders per request instead of baking the localhost fallbacks
// injected below into a prebuilt page.
export const dynamic = "force-dynamic";

// What the injected script (below) sets the browser-side origins to.
//
// Dev: the dev server proxies `/v1`, `/auth` and `/gw` under its own origin
// (`next.config.js` rewrites), so the browser must call the origin it is
// already on — whatever that is. `location.origin` resolves it in the browser,
// so one tunnel to the dev server carries the API and the gateway too. The
// tunnel's own host is named in ONECLI_EXTERNAL_URL (`devAllowedHosts` in
// `next.config.js`).
//
// Production: the absolute env-configured URLs, injected per request because a
// prebuilt image cannot bake a deployment's addresses. Browsers talk to the
// api-server and gateway directly.
const browserOriginScript = () =>
  process.env.NODE_ENV === "development"
    ? `window.__GATEWAY_API_URL__=location.origin+"/gw";window.__API_URL__=location.origin`
    : `window.__GATEWAY_API_URL__=${JSON.stringify(gatewayHttpOrigin())};window.__API_URL__=${JSON.stringify(apiOrigin())}`;

// No viewport-fit cover: the page stays inside the screen's safe area,
// so a phone turned sideways never puts its notch over the sidebar's toggle
// or a page's edge. Cover would need `env(safe-area-inset-*)` padding on
// every edge, and nothing here draws to the screen's edge on purpose.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
};

// Per request, like the origins above: the link-preview image is a full URL
// on this deployment's own address.
export const generateMetadata = (): Metadata => siteMetadata(appOrigin());

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Set by proxy.ts alongside the request's Content-Security-Policy (cloud;
  // OC-01). Next stamps it on its own scripts automatically; this reaches the
  // inline scripts Next does not own — next-themes' theme bootstrap and the
  // self-host origin injection below. Absent (onprem) it renders as no attr.
  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <html
      lang="en"
      suppressHydrationWarning
      // The scrollbar's room is always kept, so a page that scrolls and one
      // that does not sit in the same place.
      className="bg-background scrollbar-gutter-stable"
    >
      {!pinnedOrigins && (
        <head>
          <script
            nonce={nonce}
            dangerouslySetInnerHTML={{
              __html: browserOriginScript(),
            }}
          />
        </head>
      )}
      <body
        className={`${inter.variable} ${geistMono.variable} font-sans`}
        suppressHydrationWarning
      >
        <AuthProvider localSignIn={buildCapability("localSignIn")}>
          <QueryProvider>
            <ThemeProvider
              attribute="class"
              defaultTheme="light"
              enableSystem
              disableTransitionOnChange
              nonce={nonce}
            >
              <ThemeColorSync />
              <ScrollbarGutterWidth />
              {/* Reads the URL: its own boundary, so it never holds the
                  page back. */}
              <Suspense fallback={null}>
                <NavigationProgress />
              </Suspense>
              {children}
              <Toaster />
            </ThemeProvider>
          </QueryProvider>
        </AuthProvider>
      </body>
    </html>
  );
}
