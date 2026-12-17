# Trusted batch review

The offline coordinator accepts only isolated leverage followed by an order for the same market and network. It checks both actions and the combined daily budget under the ledger lock. It records a replay marker before consulting the trusted leverage adapter. Only a matching confirmation permits a durable order debit. A rejection or ambiguous result never authorizes the order. A retry of the same order in the same ledger day cannot invoke the adapter again. There is no refund path. A new order requires a new review.

No queue or network transport is connected. Tests use simulated receipts. The adapter belongs inside the trusted process. Never expose it as an application-supplied callback, a job field or an HTTP confirmation endpoint. A hash binds the expected work but does not prove venue acceptance. The existing independent jobs remain unchanged.

Before rollout, require authenticated venue acknowledgement, non-exportable custody, a bounded lock interval and fail-closed reconciliation across crashes and daily rollover. Preflight both signing operations privately before sending anything. Keep the order sealed until the debit has committed. Reconcile a leverage-only result on any later failure, including a lost acknowledgement. Keep a durable cross-day replay journal. Exercise the queue and process boundaries under review before claiming end-to-end protection.

## Reconciliation rehearsal

The batch test reloads the persisted ledger after an unknown reply and a simulated interruption inside the adapter. Both retain a same-day marker with no debit. Repeated review must leave the file unchanged. Across the full sequence only the confirmed order contributes to the final per-asset totals.

A marker alone cannot distinguish a rejection from a lost acknowledgement. A different ledger day hides prior markers, as the test demonstrates. Quarantine unresolved work across midnight. A future independent journal must bind the tenant, venue, both action hashes and original ledger day, persist before contact and reconcile authenticated leverage and order status against the durable debit. Escalate any mismatch to a human. Never infer permission to resend or refund from an absent record. Panic unwinding does not simulate power loss.

The test-only SQLite rehearsal in `test/batch-rollover.test.ts` persists a simulated attempt before any result. Tenant, venue and order identify a replay even if the ledger day or leverage changes. Reconciliation additionally matches the original day and leverage. All partial combinations remain pending. A complete simulated match is terminal and never releases the replay marker. Two database connections exercise uniqueness across writers after reopening the file.

The booleans stand for simulated evidence. They provide no authentication. This test does not integrate a signer, establish atomicity with the real ledger, simulate power loss or authorize retries. Production still needs independently authenticated receipts, crash testing and human review.

## Accounting sign-off for issue #191

The Dec 17 review approves D27 for refusal only. A submission through whale-signer containing both an order and a leverage change is one indivisible request. Reject it before preflight, signing, journaling or transport, including retries and reversed action order. The executor reports the request as unsent because it never reached a signer. No order debit exists to reverse. The reviewed path is in [sendHypercore](../src/broadcast.ts) and the [submission tests](../test/hyperliquid-rejections.test.ts).

A held signature is a different outcome. A hold does not post to the venue and still consumes signer budget because a valid signature could be released. Never refund based on the caller reporting failure, an absent receipt, or a timeout. Keep the existing reservation on ambiguity. Do not split a rejected batch into independent submissions to retry it.

This decision supersedes the requirement for a receipt adapter only while combined submissions remain disabled. The existing offline coordinator is a rehearsal and cannot authorize submission. Reopen review before any change to signer custody, reservation timing, batch admission or settlement. Supporting actual execution requires authenticated venue proof and durable cross-day reconciliation as described above.
