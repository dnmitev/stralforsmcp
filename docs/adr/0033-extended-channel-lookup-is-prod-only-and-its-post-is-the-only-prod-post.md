---
status: accepted
---
# Extended channel lookup is PROD only, and its POST is the only POST the PROD guard allows

The vendor's Channel Lookup API has a second, extended request. For each candidate it takes recipient data per lookup channel (a personal number for Kivra and Billo; a personal number plus optional name, address and contact details for eInvoice B2C; a lookup id, format and scheme code for eInvoice B2B) and answers, per candidate, the lookup channels where the recipient is available and where it is not. The vendor serves it in PROD only: the TEST environment does not answer it. Both PROD clients hold the Channel Lookup scopes.

Until now the PROD write guard allowed no POST at all (ADR 0001, ADR 0032), and `channel_lookup` was TEST only (ADR 0020).

## Decision

1. **The PROD guard opens exactly one POST:** `POST /rest/outputmanagement/channellookup/v1/extendedlookup` with no query. Its result is read with `GET .../extendedlookup/{uuid}`, which joins the PROD reads. The rule is on the parsed path, like the others: a query, a trailing slash, another case, a percent-encoded spelling, another method or an extra segment are refused and counted as blocked writes. There is no flag for it. TEST allows the same two routes.
2. **A new access class, `extendedLookup`.** It is allowed in PROD (where only the `dev` role has access; `dev` and `pm` since the 2026-12-02 amendment) and denied in TEST with reason `extendedLookup`, because the vendor does not serve it there. It needs neither the write flag nor a scope claim.
3. **The plain lookup stays TEST only.** ADR 0020 is unchanged for `channel_lookup`: its POST stays refused in PROD.
4. **Every recipient field the vendor accepts may be sent.** The request uses the vendor's field names in strict objects, every string is bounded, at most 1000 candidates with unique reference ids, each with recipient data. A bad request is refused before any token fetch or socket, naming top-level fields only.
5. **Recipient data never leaves the call.** It travels only in the request body. It is not logged, audited, put in spans or metrics, echoed in errors or returned; vendor error bodies that echo it stay out of error messages and their serialisation. The correlation id is masked by position in logs and never returned.

   *Amended 2026-12-01:* the correlation id **is** returned, in every answer, together with a status (`ready` or `running`). The tool has two modes: start a lookup with candidates, or read one with a correlation id (exactly one of them; reading never POSTs). A lookup that is not ready within the call's wait is an answer with status `running`, not an error. The id is still masked in logs and never audited, put in spans or metrics. Anyone with the `dev` role on the same PROD profile who holds an id can read that lookup's answer: reference ids and channel names, never recipient data. Read mode can also read lookups this server did not start (other integrations on the same vendor client); their reference ids are returned unless they contain a run of 6 or more digits, so a reference id that is a name would reach a developer. Accepted: PROD is `dev` only, and the same answer is readable with the profile's credentials outside this server. Revisit if PROD opens to other roles.

## Consequences

- PROD now has one route that the blocked-write alert no longer covers. It creates no document and sends nothing; the vendor documents it as a lookup.
- Because names, addresses and contact details may pass, rule 5 is load-bearing: canary tests pin it on the success and the error paths.
- The tool built on these operations returns only reference ids and channel lists, never vendor free text.
- With the 2026-12-01 amendment, calling again after `running` with the correlation id reads the same lookup instead of starting a new one. An unknown or expired id also answers `running` (the vendor answers it like a pending one), so the tool tells the caller to start a new lookup if it stays `running` for about a minute.
- Revisit when the vendor serves the extended lookup in TEST, or adds a route or field to it.

_Amended 2026-12-02: the `pm` role reaches PROD like `dev` (ADR 0007 amendment), so `pm` may call this tool too. Candidates must be synthetic data or the caller's own test data unless the caller is entitled to process that recipient's data; questions and answers pass through the caller's AI client._

Partly supersedes ADR 0020 (the extended request only; `channel_lookup` stays TEST only).
