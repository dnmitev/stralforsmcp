---
status: accepted
---
# One deployment may serve TEST and PROD profiles; the environment belongs to the profile

Until now one server process talked to one vendor environment (`STRALFORS_ENV`), and TEST and PROD were separate releases. A team that runs one remote for its developers then needs two URLs, two client setups and two deployments, only to reach the few PROD-only reads (such as the extended channel lookup) from the same assistant session.

## Decision

1. **Each credential profile carries its environment** (`STRALFORS_PROFILE_<ID>_ENV`, chart `profiles[].env`), default `STRALFORS_ENV`. The base URL, the client write guard and the policy of a call follow the profile the call uses.
2. **The profile and its environment are chosen once per call, before the policy decision.** A named profile brings its environment. With no profile named, the only profile in which the tool is allowed for this caller is filled in. If several fit, the call answers "profile is required", so a PROD profile is never picked silently while a TEST one also fits. The policy rules (ADR 0007) and the PROD route table (ADR 0032, ADR 0033) are unchanged; only their environment input moves from the process to the profile.
3. **A release that holds any PROD profile is a PROD release for every guard:**
   - writes are refused at start (`STRALFORS_ALLOW_WRITE=true` is a configuration error);
   - the chart refuses `allowWrite`, a public ingress, extra hostnames and a missing internal ingress class;
   - PROD tools and profiles stay `dev`-only, and reach follows the token's `envs`.
4. **A caller sees a tool if it is allowed in at least one served environment, and only the profiles it may use.** A PROD profile id answers "unknown profile" to a caller without PROD access; the audit keeps the real reason.
5. **The audit line names the profile** (its configured id, ADR 0008 amended) and its environment, including blocked writes.
6. **Separate TEST and PROD releases remain the default and the recommended setup for operators.** A mixed release is allowed when the operator accepts its consequences explicitly.

## Consequences

- PROD credentials live wherever the mixed release runs, in the same pod, with the same ServiceAccount and IAM role as the TEST credentials. If that is not a PROD cluster, the operator records the acceptance of that risk with an owner, a scope and revisit triggers.
- A mixed release has no public ingress. TEST callers without VPN need a separate TEST-only release.
- PROD reach inside the release rests on the token list (`envs` + `dev` or `pm` role, ADR 0007 amended 2026-12-02). Review who holds `prod` envs before enabling a PROD profile and before upgrading to 0.8.0.
- A profile without its own environment silently takes `STRALFORS_ENV`. A PROD credential set marked as TEST fails closed (its token request goes to the TEST host and is refused), but it has then been presented to the wrong host. The start log prints one `profile.env` line per profile to check this, and the chart refuses per-profile environments on images older than 0.7.0, which ignore them.
- One upstream concurrency cap is shared by both environments (ADR 0025).

## Considered options

- **A second deployment for PROD:** clean separation, but a second URL, client setup and set of Secrets for a handful of read calls. It remains the operator default.
- **A second URL or path on the same deployment:** the same credential co-location without the per-call policy, and twice the client setup.
