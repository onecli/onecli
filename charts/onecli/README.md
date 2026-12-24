# OneCLI Helm chart

OneCLI on Kubernetes: the dashboard, the API, the credential-injecting
gateway, and the migrations Job, with no Docker daemon anywhere.

It is the Kubernetes counterpart of the [Docker Compose stack](../../docs/self-hosting.md)
and runs the same images with the same configuration. Amazon EKS is the
reference platform; any conformant Kubernetes 1.30+ with a
NetworkPolicy-enforcing CNI works.

## What you get

| Component    | Kind        | Notes                                                                 |
| ------------ | ----------- | --------------------------------------------------------------------- |
| `web`        | Deployment  | The dashboard (Next.js), port 10254                                   |
| `api`        | Deployment  | The one API server, port 10256. One replica (in-process event bus)    |
| `gateway`    | Deployment  | MITM proxy, port 10255. CA from a Secret, read-only root, no volume   |
| `migrations` | Job         | `prisma migrate deploy`, one per install/upgrade; the api waits on it |
| `postgresql` | StatefulSet | **Evaluation only.** Bring your own for production                    |

Every pod runs non-root with all capabilities dropped and the default seccomp
profile, which is what Pod Security Admission `restricted` requires.

## Install

### 1. Secrets

Create the application secrets in the release namespace. They are yours to
keep: `SECRET_ENCRYPTION_KEY` encrypts every credential OneCLI stores, and
losing it orphans them all.

```sh
kubectl create namespace onecli
kubectl -n onecli create secret generic onecli-secrets \
  --from-literal=BETTER_AUTH_SECRET="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=SECRET_ENCRYPTION_KEY="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=GATEWAY_INTERNAL_SECRET="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=CREDENTIAL_PEPPER_SECRET="$(head -c 32 /dev/urandom | base64)"
```

Any secret manager that materialises a Kubernetes Secret with those keys
(External Secrets Operator, Sealed Secrets, Vault) works the same way: name
it in `secrets.existingSecret`.

For a throwaway evaluation, `secrets.generate.enabled=true` runs a Job that
mints them into `<release>-secrets` instead. It never changes an existing
value; on upgrades it only adds keys a newer chart introduced.

### 2. Database

For production, bring a PostgreSQL 16+ you operate (RDS, Cloud SQL, a
Postgres operator) and hand the chart its URL:

```sh
kubectl -n onecli create secret generic onecli-database \
  --from-literal=DATABASE_URL='postgresql://onecli:PASSWORD@db.example.internal:5432/onecli?sslmode=require'
```

Then set `database.enabled=false` and `database.external.existingSecret=onecli-database`.
The chart refuses to render with both the bundled database and an external
one, or with neither.

The bundled `postgresql` (on by default) is one replica on one PVC with no
backups. It exists so a first install works with nothing else. Do not run
production on it.

### 3. Install

```sh
helm install onecli oci://ghcr.io/onecli/charts/onecli \
  --namespace onecli \
  --set externalUrl=https://onecli.example.com \
  --set secrets.existingSecret=onecli-secrets \
  --set database.enabled=false \
  --set database.external.existingSecret=onecli-database \
  --set httpRoute.enabled=true \
  --set 'httpRoute.parentRefs[0].name=my-gateway'
```

`externalUrl` is the one address people open OneCLI at. Everything else
derives from it: with `https://`, your Ingress or Gateway API route serves
the whole product on one origin and the chart's route splits the paths.

Watch the rollout with `kubectl -n onecli get pods -w`. The api waits for
the migrations Job before it serves; the dashboard and gateway wait for the
api. The first account to sign up owns the install.

### 4. Routing

One origin, split by path:

| Path                                                                                                         | Backend   |
| ------------------------------------------------------------------------------------------------------------ | --------- |
| `/v1`, `/v2`, `/mcp`, `/auth`, `/.well-known/oauth-protected-resource`                                       | `api`     |
| `/auth.md`, `/.well-known/oauth-authorization-server` (exact)                                                | `api`     |
| `/gw` (prefix-stripped: `/gw/x` reaches the gateway as `/x`)                                                 | `gateway` |
| `/auth/login`, `/auth/login/*`, `/auth/signup`, `/auth/cli`, `/auth/forgot-password`, `/auth/reset-password` | `web`     |
| everything else                                                                                              | `web`     |

Those five `/auth` paths are dashboard pages that share the api's prefix.
The split is by path only: the dashboard forwards the one form submit on
them (`POST /auth/reset-password`) to the api itself, so no method-aware
routing is ever needed.

With Gateway API (`httpRoute.enabled=true`), the chart's HTTPRoute expresses
the prefix strip natively and works on every conformant implementation (EKS
with the AWS Load Balancer Controller, Envoy Gateway, Cilium, Istio). Point
`httpRoute.parentRefs` at your Gateway.

With Ingress (`ingress.enabled=true`), there is no portable prefix strip, so
add your controller's rewrite annotation for `/gw` through
`ingress.annotations`. For ingress-nginx:

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/use-regex: "true"
    nginx.ingress.kubernetes.io/rewrite-target: /$2
    nginx.ingress.kubernetes.io/proxy-body-size: 32m
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
```

with the `/gw` path written as `/gw(/|$)(.*)`, which the chart emits when
`ingress.className` is `nginx`.

### 5. Private destinations

Agents reach the internet only through the gateway. To let them reach
internal services (a self-hosted Jira, a private package registry), list
those in `gateway.allowPrivateDestinations`.

## Amazon EKS

The chart was tested end to end on EKS Auto Mode (Kubernetes 1.33) with the
AWS Load Balancer Controller's Gateway API support. The cluster needs four
things before `helm install`, none of which the chart can do for you:

1. A default StorageClass. Auto Mode ships none, and the bundled database
   is a PVC. Encrypted gp3 is a good default:

   ```yaml
   apiVersion: storage.k8s.io/v1
   kind: StorageClass
   metadata:
     name: auto-ebs-sc
     annotations: { storageclass.kubernetes.io/is-default-class: "true" }
   provisioner: ebs.csi.eks.amazonaws.com
   volumeBindingMode: WaitForFirstConsumer
   parameters: { type: gp3, encrypted: "true" }
   ```

2. Network policy enforcement (for the bundled database's NetworkPolicy).
   Auto Mode's VPC CNI enforces NetworkPolicy only after you ask:

   ```yaml
   apiVersion: v1
   kind: ConfigMap
   metadata: { name: amazon-vpc-cni, namespace: kube-system }
   data: { enable-network-policy-controller: "true" }
   ```

3. Gateway API routing. Auto Mode's built-in load balancing speaks Ingress
   only, with no prefix strip for `/gw`. Install the Gateway API
   CRDs and the [AWS Load Balancer Controller](https://kubernetes-sigs.github.io/aws-load-balancer-controller/latest/guide/gateway/gateway/)
   (v3+, via Pod Identity), then a `GatewayClass` + `Gateway` with an ACM
   certificate on its HTTPS listener. Two controller details are easy to
   miss: target groups must use IP targets (the Services are ClusterIP),
   and the listener certificate goes on a `LoadBalancerConfiguration`, not
   on the Gateway's `certificateRefs`:

   ```yaml
   apiVersion: gateway.k8s.aws/v1
   kind: TargetGroupConfiguration
   metadata: { name: onecli-ip-targets, namespace: onecli }
   spec: { defaultConfiguration: { targetType: ip } }
   ---
   apiVersion: gateway.k8s.aws/v1
   kind: LoadBalancerConfiguration
   metadata: { name: onecli-alb, namespace: onecli }
   spec:
     scheme: internet-facing
     defaultTargetGroupConfiguration: { name: onecli-ip-targets }
     listenerConfigurations:
       - protocolPort: HTTPS:443
         defaultCertificate: arn:aws:acm:REGION:ACCOUNT:certificate/ID
   ---
   apiVersion: gateway.networking.k8s.io/v1
   kind: GatewayClass
   metadata: { name: onecli-alb }
   spec: { controllerName: gateway.k8s.aws/alb }
   ---
   apiVersion: gateway.networking.k8s.io/v1
   kind: Gateway
   metadata: { name: onecli, namespace: onecli }
   spec:
     gatewayClassName: onecli-alb
     infrastructure:
       parametersRef:
         {
           group: gateway.k8s.aws,
           kind: LoadBalancerConfiguration,
           name: onecli-alb,
         }
     listeners:
       - name: https
         protocol: HTTPS
         port: 443
         hostname: onecli.example.com
   ```

   Then `httpRoute.enabled=true` and `httpRoute.parentRefs[0].name=onecli`.
   Point your DNS at the ALB hostname the Gateway reports in
   `status.addresses`.

4. Subnet tags for the controller's subnet discovery:
   `kubernetes.io/role/elb=1` on public subnets (internet-facing ALB) and
   `kubernetes.io/cluster/<name>=shared` on all of them.

## The gateway CA

The gateway terminates TLS for agents with a private CA. The chart mints it
with a one-time Job that runs `onecli-gateway --generate-ca` and stores the
pair in `<release>-gateway-ca`. To supply your own, create a Secret with
`GATEWAY_CA_KEY` and `GATEWAY_CA_CERT` (PEM) and name it in
`gatewayCa.existingSecret`.

Mint it with the gateway binary, never with openssl. The gateway re-signs
its CA on load with its own key-identifier scheme, so a CA minted elsewhere
issues leaf certificates whose authority key identifier never matches, and
every TLS client rejects them. From any machine with Docker:

```sh
docker run --rm -v "$PWD/ca:/mint" ghcr.io/onecli/onecli-gateway:<version> --generate-ca --data-dir /mint
kubectl -n onecli create secret generic onecli-gateway-ca \
  --from-file=GATEWAY_CA_KEY=ca/gateway/ca.key --from-file=GATEWAY_CA_CERT=ca/gateway/ca.pem
```

### Changing the CA

Agents install the CA when they connect, so a new one in the Secret would
break every running agent. Change it in three steps instead, on any machine
with Docker. Start from the pair in use:

```sh
mkdir -p -m 700 ca/gateway
kubectl -n onecli get secret onecli-gateway-ca -o jsonpath='{.data.GATEWAY_CA_KEY}' | base64 -d > ca/gateway/ca.key
kubectl -n onecli get secret onecli-gateway-ca -o jsonpath='{.data.GATEWAY_CA_CERT}' | base64 -d > ca/gateway/ca.pem
```

Then run this once for each step, with `STEP` set to `publish`, `switch` and
`drop-old` in turn:

```sh
docker run --rm --user "$(id -u)" -v "$PWD/ca:/mint" ghcr.io/onecli/onecli-gateway:<version> \
  --rotate-ca "$STEP" --data-dir /mint
kubectl -n onecli create secret generic onecli-gateway-ca --dry-run=client -o yaml \
  --from-file=GATEWAY_CA_KEY=ca/gateway/ca.key --from-file=GATEWAY_CA_CERT=ca/gateway/ca.pem \
  | kubectl replace -f -
kubectl -n onecli rollout restart deployment/onecli-gateway deployment/onecli-api
kubectl -n onecli rollout status deployment/onecli-gateway
kubectl -n onecli rollout status deployment/onecli-api
```

Start the next step only when both say `successfully rolled out`: until then
an old pod may still sign with the CA of the step before.

| Step       | The gateway signs with | Agents are given | Then                       |
| ---------- | ---------------------- | ---------------- | -------------------------- |
| `publish`  | the old CA             | old and new      | wait at least two days     |
| `switch`   | the new CA             | new and old      | check that your agents run |
| `drop-old` | the new CA             | new              | delete the `ca` folder     |

The two days let the CLI, which reads the list again once a day, fetch the
new CA before the gateway signs with it. An agent that never fetches it keeps
working too: after `switch` the gateway also sends the new CA signed by the
old one. That lasts until the old one ends, or until the `switch` of a later
change: reconnect such an agent before either. A step that was already taken
changes nothing and says so.

Keep the `ca` folder private and in place until the last step: between
`publish` and `switch` it holds the only copy of the new key.

## Upgrades

```sh
helm upgrade onecli oci://ghcr.io/onecli/charts/onecli --namespace onecli \
  --reset-then-reuse-values
```

`--reset-then-reuse-values` (Helm 3.14+) keeps your settings and picks up
the new chart's defaults for anything you never set. Prefer it to
`--reuse-values`, which replays the previous release's values in place of
the new defaults, so a value a newer chart introduced arrives empty. Even
better, keep your values in a file and pass `-f values.yaml` on every
upgrade.

Each upgrade creates a new migrations Job; the api's init container waits
for the schema to be current.

With `migrations.useHelmHooks=true` the Job runs as a pre-upgrade hook
instead: Helm blocks until it completes and fails the release if it fails.
Argo CD and Flux users usually prefer this.

## Uninstall

`helm uninstall onecli` removes everything in the release namespace.

## Values

Every value is documented in place in [`values.yaml`](values.yaml). The ones
most installs touch:

| Value                              | Default            | What it does                                        |
| ---------------------------------- | ------------------ | --------------------------------------------------- |
| `externalUrl`                      | (required)         | The URL people open OneCLI at                       |
| `secrets.existingSecret`           | `""`               | Your Secret with the application secrets            |
| `secrets.generate.enabled`         | `false`            | Mint them with a Job instead (evaluation)           |
| `database.enabled`                 | `true`             | Bundled PostgreSQL (evaluation only)                |
| `database.external.existingSecret` | `""`               | Your Secret with `DATABASE_URL` (production)        |
| `image.tag`                        | chart `appVersion` | Pin a OneCLI version                                |
| `httpRoute.enabled` / `parentRefs` | `false` / `[]`     | Gateway API route for `externalUrl`                 |
| `ingress.enabled` / `className`    | `false` / `""`     | Ingress for `externalUrl`                           |
| `gateway.allowPrivateDestinations` | `""`               | Internal hosts agents may reach through the gateway |

## What the chart does not do

- Scale the api. Self-hosted installs run one api replica (its event bus is
  in-process), and the chart refuses `api.replicas > 1`.
- Scale the gateway without shared state. Pending approvals and the config
  cache live in each gateway's memory, so the chart refuses
  `gateway.replicas > 1` unless `SHARED_STORE_URL` (shared stores, on a
  gateway build that has them) is set in `gateway.extraEnv`.
- Expose the raw proxy. The gateway's CONNECT proxy on :10255 stays
  in-cluster. For agents on other
  machines, `gateway.service.type=LoadBalancer` exposes it; a VPN is the
  recommended transport.
- Serve TLS on the agent port. The gateway reads `GATEWAY_TLS_CERT_FILE` and
  `GATEWAY_TLS_KEY_FILE`, but the chart mounts no files into it. Terminate TLS
  in front of the gateway instead.
- Back anything up. The bundled database is a plain PVC. Use your platform's snapshot tooling.
