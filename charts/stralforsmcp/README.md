# stralforsmcp Helm chart

Runs the stralforsmcp image. The chart never creates or contains a Secret: every sensitive value is read from Kubernetes Secrets that you create (by hand, or with an external secret operator) and reference by name. Secrets are mounted as volumes without `subPath`, so rotated Secrets reach the pod for the files: certificate, key and passphrase hot-swap (ADR 0013) and the token list reloads. Not everything rotates live: client id and client secret, the `action-ids` key and the OTLP headers Secret (the last two are read once through env `secretKeyRef`) need a pod restart (for example `kubectl rollout restart`).

## Secrets to create

| Secret (value key) | Keys | Mounted at |
|---|---|---|
| `tokenList.secretName` | `token-list.json` (name set by `tokenList.key`) | `/run/creds/token-list` |
| each `profiles[].secretName` | `client-id`, `client-secret`, `client.pem`, `client.key`; optional `key-passphrase` (when `passphrase: true`); optional `action-ids` (read through an optional `secretKeyRef`) | `/run/creds/<profile id>` |
| `otlp.headersSecret.name` | `headers` (name set by `otlp.headersSecret.key`); only used when `otlp.endpoint` is set | env `OTEL_EXPORTER_OTLP_HEADERS` |

Create them from files you own; never put values on the command line:

```sh
kubectl create secret generic example-token-list \
  --from-file=token-list.json=/path/to/operator-owned/token-list.json

kubectl create secret generic example-profile-a \
  --from-file=client-id=/path/to/operator-owned/client-id \
  --from-file=client-secret=/path/to/operator-owned/client-secret \
  --from-file=client.pem=/path/to/operator-owned/client.pem \
  --from-file=client.key=/path/to/operator-owned/client.key
```

## Install

Each release publishes the chart as a signed OCI artifact at `oci://ghcr.io/dnmitev/charts/stralforsmcp`; its version is the chart `version` in `Chart.yaml`, not the app version (ADR 0030). Verify the digest before you install:

```sh
cosign verify \
  --certificate-identity-regexp '^https://github.com/dnmitev/stralforsmcp/\.github/workflows/chart\.yml@refs/tags/v.*$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/dnmitev/charts/stralforsmcp@sha256:<chart-digest>
```

`helm show values oci://ghcr.io/dnmitev/charts/stralforsmcp --version <chart-version>` prints the defaults. A tool that takes a registry source (repository `ghcr.io/dnmitev/charts`, chart `stralforsmcp`) uses the chart version as the revision. To install from a checkout instead, use `./charts/stralforsmcp` in place of the OCI reference and drop `--version`.

`image.tag` has no default and is required. Replace every `<placeholder>` below before running the command (an unquoted `<` or `>` is a shell redirection).

```sh
helm install stralforsmcp oci://ghcr.io/dnmitev/charts/stralforsmcp --version <chart-version> \
  --set 'image.tag=<release-tag>' \
  --set 'profiles[0].id=example-profile' \
  --set 'profiles[0].country=<country-code>' \
  --set 'profiles[0].secretName=example-profile-a' \
  --set tokenList.secretName=example-token-list \
  --set 'networkPolicy.ingressControllerNamespace=<ingress-controller-namespace>' \
  --set 'networkPolicy.prometheusNamespace=<prometheus-namespace>' \
  --set 'ingress.internal.enabled=true' \
  --set 'ingress.internal.className=<ingress-class>' \
  --set 'ingress.internal.hosts[0].host=<mcp-hostname>' \
  --set 'ingress.internal.hosts[0].paths[0].path=/' \
  --set 'ingress.internal.hosts[0].paths[0].pathType=Prefix'
```

## Guards

- `stralfors.env` is `test` or `prod`. With `prod`, rendering requires `ingress.internal.enabled` true with a non-empty `ingress.internal.className`, and independently fails if `stralfors.allowWrite` is true, `ingress.public.enabled` is true or `extraHostnames` is set (hostnames then come only from the internal ingress). The chart cannot know what your internal class exposes: keeping that class internal-only is the operator's job.
- `profiles[].env` (optional, `test` or `prod`, default `stralfors.env`) sets the environment of one profile, so a single release can serve TEST and PROD profiles; it is rendered as `STRALFORS_PROFILE_<ID>_ENV`. The PROD guards above apply to the whole release when `stralfors.env` or any profile is `prod`. `profiles[].env` needs app version 0.7.0 or newer: older images ignore it and would send PROD credentials to the TEST host, so rendering fails for a plain semver `image.tag` below 0.7.0 (digest-only and non-semver tags are not checked). See [ADR 0034](../../docs/adr/0034-one-deployment-may-serve-test-and-prod-profiles.md).
- Shutdown budget (ADR 0023): `terminationGracePeriodSeconds * 1000` must exceed `readyDelayMs + drainMs + 8000` (3 s client close + 5 s telemetry flush); rendering fails otherwise. Defaults: 5000 + 10000 + 8000 = 23 s inside a 30 s grace. A larger `STRALFORS_TIMEOUT_MS` needs a larger `drainMs` and grace.
- `extraEnv` may not set a variable the chart sets itself (including any `STRALFORS_PROFILE_*`) or one that moves the listeners the probes, Services and NetworkPolicy assume (`MCP_PORT`, `MCP_LISTEN_HOST`, `MCP_METRICS_PORT`, `MCP_METRICS_HOST`), the knowledge variables (`KNOWLEDGE_DIRS`, `KNOWLEDGE_PUBLIC_DIR`) and any `OTEL_EXPORTER_OTLP_*` (use `otlp.*`, so credentials stay in a Secret); `value` must be a string (quote numbers), and `extraVolumes` / `extraVolumeMounts` may not reuse the names `token-list` or `creds-<profile id>`, and a mount may not sit under `/run/creds`.
- Rendering fails when there is no hostname (ingress hosts plus `extraHostnames` feed `MCP_HOSTNAMES`).
- Ingress backends only target port 3000. Metrics (9464) are served only by the separate `<release>-stralforsmcp-metrics` ClusterIP Service; with `networkPolicy.enabled`, the rendered policy allows port 9464 from `networkPolicy.prometheusNamespace` (see NetworkPolicy below for what it does and does not guarantee).

## Rollouts, probes and memory

- On SIGTERM the server turns `/readyz` to 503 and keeps serving for `readyDelayMs` so the endpoint is removed from the Service and the ingress before the listener closes, then drains for `drainMs`. There is no `preStop` hook: the image is distroless (no shell, no `sleep`) and the server delays itself. A startup probe (`/healthz`, up to 60 s), a liveness probe (`/healthz`) and a readiness probe (`/readyz`) have explicit timings. Readiness never depends on Stralfors or the token list (ADR 0023).
- `heapMaxMb` sets `NODE_OPTIONS=--max-old-space-size`. Keep it at about 75 % of `resources.limits.memory` (192 for the default 256Mi); raise both together.

## Settings beyond the first-class values

First-class: `logLevel` (`MCP_LOG_LEVEL`), `rate.perMinute` / `rate.burst` (`MCP_RATE_PER_MINUTE`, `MCP_RATE_BURST`), `readyDelayMs`, `drainMs`, `stralfors.*`. Everything else the server reads (the root README lists each variable) goes through `extraEnv`, for example `MCP_TOOL_OUTPUT_MAX_BYTES`, `MCP_RULES_CACHE_S`, `MCP_UPSTREAM_CONCURRENCY`, `MCP_TOKEN_STALE_MS`, `MCP_TRACE_SAMPLE_RATIO`, `MCP_MAX_BODY_BYTES`, `STRALFORS_MAX_BODY_BYTES`, `STRALFORS_TOKEN_REFRESH_MARGIN_S`, `MCP_HEARTBEAT_S`. Secrets still go by file path (ADR 0005): use `extraVolumes` plus `extraVolumeMounts`, not a literal in `extraEnv`.

The knowledge overlay (`KNOWLEDGE_DIRS`) is deliberately not offered: resource and prompt policy parity (plan 05-04) lands first, and whether a publicly reachable TEST deployment may mount an overlay is decided in plan 05-03.

## NetworkPolicy

`networkPolicy.enabled` defaults to true. The policy this chart renders allows port 3000 from `networkPolicy.ingressControllerNamespace` and port 9464 from `networkPolicy.prometheusNamespace`, and nothing else. Isolation only holds if your CNI enforces NetworkPolicy and no other policy selecting the pod admits more; traffic from the pod's own node (kubelet probes) is exempt. **Set both namespaces to your cluster's real names before every install and upgrade** (the defaults are `ingress` and `monitoring`): with an enforcing CNI and a controller in, say, `ingress-nginx`, Helm succeeds but the route stops working. There is no egress policy yet.

## Monitoring objects (opt-in)

`prometheusRule.enabled` renders a `PrometheusRule` with example alerts (upstream errors, vendor heartbeat, certificate expiry at 30 and 7 days, stale token list, failing credential reload, 5xx rate, restarts). `serviceMonitor.enabled` renders a `ServiceMonitor` for the metrics Service. Both need the Prometheus Operator CRDs, so they default to off. Thresholds are fixed examples: copy the rules into your own repository to tune them. The restart alert needs kube-state-metrics. Each alert's `runbook_url` is `prometheusRule.runbookUrl` plus a section of [docs/runbook.md](../../docs/runbook.md); a chart test fails if a rule names a metric the server does not emit or a runbook section that does not exist. Set `prometheusRule.labels` / `serviceMonitor.labels` to what your Prometheus selects on.

`prometheusRule.alertLabels` adds labels to every alert for Alertmanager routing (for example `team: my-team`); each alert keeps its own `severity`. Check where your Alertmanager sends `severity: critical` before you enable the rules in a shared cluster.

`grafanaDashboard.enabled` renders a ConfigMap with a Grafana dashboard (`dashboards/stralforsmcp.json`, metrics only) labelled `grafana_dashboard: "1"`, which the kube-prometheus-stack Grafana sidecar loads by default; change `grafanaDashboard.labels` for another sidecar setup and add a folder with `grafanaDashboard.annotations`. It picks the namespace and job with variables, so one copy shows every release. If several releases share a Grafana, enable it on one of them, or give each its own `grafanaDashboard.uid`: Grafana keeps only one dashboard per uid.

Not included: ExternalSecret or IRSA objects, HPA. Pass IRSA-style annotations with `serviceAccount.annotations`.
