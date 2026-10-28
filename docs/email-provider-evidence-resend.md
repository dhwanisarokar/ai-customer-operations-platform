# Resend: evidence record

**Status: NO REAL-PROVIDER VERIFICATION HAS BEEN PERFORMED.** This file is the template the sandbox activity fills in
([plan](email-inbound-sandbox-verification.md)). While it contains no observed results, neither `ProviderReadiness` (sending) nor
`inboundReadiness` (receiving) may be changed to `verified`, and the code must not point at this file as evidence.

Rules for entries: UTC timestamps; test ids from the plan; redact addresses to the test domain; never record keys, signing secrets, full
authentication headers or message bodies (a test marker is enough); say plainly when observed behavior deviated from the expected one.

## Environment of the run

| Item                         | Value           |
| ---------------------------- | --------------- |
| Date and operator            | _not performed_ |
| Sandbox account / project    | _not performed_ |
| Test domain                  | _not performed_ |
| Platform instance and commit | _not performed_ |
| Disposable database / Redis  | _not performed_ |

## Observations

| Id         | Expected (see plan)                     | Observed        | Time (UTC) | Deviation | Evidence pointer (redacted) |
| ---------- | --------------------------------------- | --------------- | ---------- | --------- | --------------------------- |
| H-1        | held row, one fetch, ledger after       | _not performed_ |            |           |                             |
| H-2        | tampered/unsigned: 401, no side effects | _not performed_ |            |           |                             |
| H-3        | stale: 401                              | _not performed_ |            |           |                             |
| H-4        | oversize: 413                           | _not performed_ |            |           |                             |
| H-5        | repeat: duplicate                       | _not performed_ |            |           |                             |
| H-6        | two notifications: one row              | _not performed_ |            |           |                             |
| H-7        | documented response shape               | _not performed_ |            |           |                             |
| H-8        | restricted key: 503, retried            | _not performed_ |            |           |                             |
| H-9        | invalid key (400): 503, retried         | _not performed_ |            |           |                             |
| H-10       | over quota (403): acknowledged          | _not performed_ |            |           |                             |
| H-12       | only the documented request             | _not performed_ |            |           |                             |
| H-13..H-17 | content, attachments, automated mail    | _not performed_ |            |           |                             |
| H-18..H-26 | routing matrix                          | _not performed_ |            |           |                             |
| H-27..H-32 | review workflow                         | _not performed_ |            |           |                             |

## Sender-authentication findings

_not performed_ (raw key names of `authentication` and of headers Resend adds; whether any domain evidence exists; the resulting policy).

## Routing findings

_not performed_ (what `received_for` contains per case; whether it is derived by Resend).

## Teardown

_not performed_

## Conclusion

Inbound readiness: **declared (unverified)**. Outbound readiness: **declared (unverified)**. The activation gate is closed.
