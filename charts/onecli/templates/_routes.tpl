{{/*
The one-origin path split, shared by the Ingress and the HTTPRoute:

  /v1, /v2, /mcp, /auth → api        (api surface; better-auth lives at /auth)
  /.well-known/oauth-protected-resource{,/*}, and the exact paths
  /.well-known/oauth-authorization-server and /auth.md
                        → api        (what an agent or a chat app reads
                                      before it has a credential)
  /gw                   → gateway    (prefix-stripped: /gw/x → /x)
  the dashboard's own /auth pages → web (exact: /auth/login{,/*}, /auth/signup,
                        /auth/cli, /auth/forgot-password, /auth/reset-password;
                        the dashboard forwards form submits on these to the api
                        itself, so no method rule is needed anywhere)
  /                     → web

A prefix matches whole path segments, so /auth never takes the dashboard's
/authorize pages.

The page list mirrors apps/web/src/proxy.ts WEB_AUTH_PAGES and the api's
paths mirror packages/api/src/lib/api-surface.ts; the repo's
scripts/helm-chart.test.mjs pins them together.
*/}}

{{- define "onecli.routes.webAuthPages" -}}
- /auth/login
- /auth/signup
- /auth/cli
- /auth/forgot-password
- /auth/reset-password
{{- end -}}

{{- define "onecli.routes.apiPrefixes" -}}
- /v1
- /v2
- /mcp
- /auth
- /.well-known/oauth-protected-resource
{{- end -}}

{{- define "onecli.routes.apiExactPaths" -}}
- /auth.md
- /.well-known/oauth-authorization-server
{{- end -}}

{{/* The host part of externalUrl (no scheme, no port). */}}
{{- define "onecli.externalHost" -}}
{{- $noScheme := regexReplaceAll "^https?://" .Values.externalUrl "" -}}
{{- regexReplaceAll ":[0-9]+$" $noScheme "" -}}
{{- end -}}
