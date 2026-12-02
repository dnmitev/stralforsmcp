---
status: accepted
---
# Policy rules run in a fixed order and a write in prod is denied by a constant

The policy evaluates one tool call as environment, then role, then write, then validate (see the note below), then scope; the first failing rule is the single reason reported. The denial of any write-level tool in `prod` is a literal in the policy with no configuration input, so no flag, token list entry or scope can enable it; the `allowWrite` setting only matters in `test`. Fixed order keeps the reason code deterministic for audit and tests, and the constant means that opening prod writes is a code change that goes through review, not a deployment setting that could be flipped by mistake. Switching to a configurable rule set later would require re-deriving every reason-code expectation in the audit trail.

_Note, 2026-11-12: a validate rule now sits between write and scope. A validate-level tool in `prod` is denied with reason `validate` unless the prod-validate setting is on; the write constant is unchanged._

_Amended 2026-12-01: the environment input of a call is the environment of the profile it uses, chosen once before the rules run (ADR 0034). Rule order and the prod write constant are unchanged; a tool is listed when it passes in at least one environment the server serves._

_Amended 2026-12-02: the role rule lets `dev` and `pm` into `prod`; `qa` and any role outside the known set are denied with reason `role`. Reason: much testing has to run against PROD because of vendor specifics, and PMs do part of it (maintainer decision). Rule order and the prod write constant are unchanged, so no role ever writes in `prod`. The role set stays a code constant, not a setting._
