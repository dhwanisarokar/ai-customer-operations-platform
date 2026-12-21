# Resend: evidence record

**Inbound sandbox verification is in progress.** See the [verification plan](email-inbound-sandbox-verification.md). Production activation remains blocked for both sending and receiving.

Rules for entries: UTC timestamps; test ids from the plan; redact addresses to the test domain; never record keys, signing secrets, full
authentication headers or message bodies (a test marker is enough); say plainly when observed behavior deviated from the expected one.

## Environment of the run

| Item                         | Value                                                                                                                 |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Date and operator            | 2026-12-21, project owner sent Test 001 and Codex checked local records                                               |
| Sandbox account / project    | Resend inbound sandbox                                                                                                |
| Test domain                  | urkiorexio.resend.app                                                                                                 |
| Platform instance and commit | Local route handler at 03e98b4 with working tree changes, behind the restricted forwarder and Cloudflare Quick Tunnel |
| Disposable database / Redis  | Local ai_ops_fresh_test and sandbox Redis database 3                                                                  |

## Observations

| Id         | Expected (see plan)                     | Observed                                    | Time (UTC)          | Deviation                             | Evidence pointer (redacted) |
| ---------- | --------------------------------------- | ------------------------------------------- | ------------------- | ------------------------------------- | --------------------------- |
| H-1        | held row, one fetch, ledger after       | HTTP 200, one held row and one ledger entry | 2026-12-21 13:46:02 | Fetch count unmeasured                | Test 001 below              |
| H-2        | tampered/unsigned: 401, no side effects | _not performed_                             |                     |                                       |                             |
| H-3        | stale: 401                              | _not performed_                             |                     |                                       |                             |
| H-4        | oversize: 413                           | _not performed_                             |                     |                                       |                             |
| H-5        | repeat: duplicate                       | HTTP 200, no new rows                       | 2026-12-21 13:50:42 | See Test 002                          | Test 002 below              |
| H-6        | two notifications: one row              | _not performed_                             |                     |                                       |                             |
| H-7        | documented response shape               | _not performed_                             |                     |                                       |                             |
| H-8        | restricted key: 503, retried            | _not performed_                             |                     |                                       |                             |
| H-9        | invalid key (400): 503, retried         | _not performed_                             |                     |                                       |                             |
| H-10       | over quota (403): acknowledged          | _not performed_                             |                     |                                       |                             |
| H-12       | only the documented request             | _not performed_                             |                     |                                       |                             |
| H-13..H-14 | plain text and HTML                     | _not performed_                             |                     |                                       |                             |
| H-15       | attachment metadata only                | PDF metadata stored                         | 2026-12-21 13:53:51 | Network and UI checks pending         | Test 003 below              |
| H-16       | Unicode and long subject                | Unicode preserved                           | 2026-12-21 13:55:51 | Long subject and raw encoding pending | Test 004 below              |
| H-17       | automated mail                          | _not performed_                             |                     |                                       |                             |
| H-18..H-23 | routing matrix                          | Pending                                     |                     |                                       |                             |
| H-24       | unknown recipient                       | IGNORED, unknown_recipient                  | 2026-12-21 13:57:31 | Mixed To and Cc                       | Test 005 below              |
| H-25..H-26 | disabled address and spoofed To         | _not performed_                             |                     |                                       |                             |
| H-27       | staff access and classification         | ADMIN passed, simulated MEMBER read denied  | 2026-12-21 14:02:31 | Member write and HTTP checks pending  | Test 006 and access checks  |
| H-28       | cross-organization access               | Matched unknown ID error (404)              | 2026-12-21          | Simulated ADMIN context               | Access checks below         |
| H-29       | concurrent conversion and retry         | One linked set of records                   | 2026-12-21 14:02:32 | Service layer only                    | Test 006 below              |
| H-30       | existing address                        | _not performed_                             |                     |                                       |                             |
| H-31       | post-conversion replay                  | HTTP 200, no duplicate records              | 2026-12-21 14:09:39 | Response body not logged              | Test 007 below              |
| H-32       | delivery, suppression and send counts   | All stayed at zero                          | 2026-12-21 14:02:32 |                                       | Test 006 below              |

### H-1, Test 001

All timestamps are UTC on 2026-12-21. The sandbox started with zero held messages and zero webhook events. The message carried a received timestamp of 13:45:59.911. The forwarder logged HTTP 200 in 2,402 ms. The held row was created at 13:46:02.654 and the Resend ledger entry at 13:46:02.681 with outcome HELD. Both the test subject marker and the order token matched. The dedicated organization had zero customers and zero conversations. The handler accepted the signature and retrieved the content. We did not trace individual provider requests.

### H-5, Test 002

The project owner replayed Test 001 once from the Resend dashboard. The forwarder logged HTTP 200 in 16 ms for the second 449-byte request. The UTC time above is the forwarder log modification time. The sandbox still had one Resend ledger entry (HELD) and one held message (AWAITING_REVIEW), both with their original creation timestamps. Customer and conversation counts remained zero. The duplicate prevention check passed. The forwarder did not log the response body, and the replay metric was not independently observed.

### H-15, Test 003

Two distinct messages matched the subject marker and order token on 2026-12-21. The first held row at 13:52:48.639 UTC had an empty attachment list. The second at 13:53:51.295 UTC contained exactly one attachment with only a nonempty filename, MIME type (application/pdf) and size (34,989 bytes). Both requests returned HTTP 200. The second took 2,134 ms. Both messages were awaiting review. The sandbox organization had three held messages including Test 001, zero customers and zero conversations. No attachment bytes appeared in the stored metadata. We did not trace outbound requests or inspect the live review screen.

### H-16, Test 004

At 13:55:51.268 UTC on 2026-12-21, one held message matched Test 004. The stored subject matched the sample exactly. The Hindi sentence matched after NFC and whitespace normalization. The rupee amount appeared in both fields, both emojis were preserved, and the order marker matched. Neither field contained a Unicode replacement character. The forwarder returned HTTP 200 in 1,643 ms. The sandbox had four held messages, zero customers and zero conversations. This sample did not exercise the subject length limit or establish the raw provider encoding.

### H-27, H-29 and H-32, Test 006

On 2026-12-21 UTC the operator approved conversion of Test 001. A local ADMIN fixture with no Clerk login used the stored organization membership and the application services. Viewing created no records. Classification as LEGITIMATE at 14:02:31.873 added one audit entry. Two concurrent new_customer requests produced one conversion at 14:02:32.045 and one repeated result. A subsequent retry returned the same customer, conversation and message IDs. The two audit entries both identified the sandbox admin.

The original body matched the customer message in one human-handled email conversation with one inbound email record. No outbound emails, delivery receipts or suppressions were created. The runner had no Resend credentials. The initial CommonJS-only loader failed to resolve the dynamic automation import. With the full tsx loader, the application reconciler published all three pending events with zero failures. The subsequent browser walkthrough covered reading the converted record. Conversion itself was tested at the service layer.

### Access checks after Test 006

On 2026-12-21 the sandbox administrator read the converted Test 001 record. A simulated member received service errors with status 403 for both list and detail. A simulated administrator from another organization received identical 404 status, code and message for Test 001 and an unknown ID. These read-only checks did not exercise Clerk or HTTP.

### H-31, Test 007

The operator replayed Test 001 after conversion. At 14:09:39 UTC on 2026-12-21 (forwarder log modification time), the forwarder recorded HTTP 200 in 25 ms for a 449-byte request. The forwarder did not record the response body or notification ID. The sandbox still had one converted Test 001 with the same customer, conversation and message IDs recorded in its original conversion audit. There was one inbound email record and exactly two review actions (classify and convert). No webhook ledger entries appeared after conversion. All three domain events were published and there were zero outbound emails, delivery events or suppressions.

### Authenticated browser walkthrough

On 2026-12-21, Playwright ran against the local Next.js development server in Microsoft Edge. The signed-out queue API request returned 401. A temporary Clerk development user with a local sandbox ADMIN membership opened Inbox, filtered held mail to Converted, selected Test 001, and viewed the two review actions. The converted record offered no review controls. The conversation and customer links opened the records identified by the conversion. Both checks passed in 43.5 seconds overall.

The test used Clerk test sign-in and a temporary Clerk organization to satisfy the instance's organization requirement. Cleanup removed the temporary organization, user and local membership. The run did not exercise interactive login forms, perform a new conversion, or change production readiness. See [browser setup](testing.md#browser-playwright-tests).

## Sender-authentication findings

Test 001 entered AWAITING_REVIEW with reason UNAUTHENTICATED_SENDER. The adapter recorded none for both SPF and DKIM. These normalized fields do not establish a sender authentication failure. Raw provider evidence remains unexamined.

## Routing findings

### H-24, Test 005

On 2026-12-21 UTC, the sender addressed one message to the configured support address and copied an unconfigured address on the same domain. Both webhook requests returned HTTP 200. The ledger recorded IGNORED (unknown_recipient) at 13:57:31.874 and HELD at 13:57:34.355. Exactly one matching message was held across all organizations. It belonged to the intended sandbox organization and preserved both To and Cc. The sandbox had five held messages, zero customers and zero conversations. Only one address was active. This case does not establish routing between two configured organizations (H-19) or the raw values and provenance of received_for.

## Teardown

_not performed_

## Conclusion

Inbound readiness: **declared (unverified)**. Outbound readiness: **declared (unverified)**. The activation gate is closed.
