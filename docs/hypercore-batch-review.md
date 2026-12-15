# Trusted batch review

The offline coordinator accepts only isolated leverage followed by an order for the same market and network. It checks both actions and the combined daily budget under the ledger lock. It records a replay marker before consulting the trusted leverage adapter. Only a matching confirmation permits a durable order debit. A rejection or ambiguous result never authorizes the order. A retry of the same order in the same ledger day cannot invoke the adapter again. There is no refund path. A new order requires a new review.

No queue or network transport is connected. Tests use simulated receipts. The adapter belongs inside the trusted process. Never expose it as an application-supplied callback, a job field or an HTTP confirmation endpoint. A hash binds the expected work but does not prove venue acceptance. The existing independent jobs remain unchanged.

Before rollout, require authenticated venue acknowledgement, non-exportable custody, a bounded lock interval and fail-closed reconciliation across crashes and daily rollover. Preflight both signing operations privately before sending anything. Keep the order sealed until the debit has committed. Reconcile a leverage-only result on any later failure, including a lost acknowledgement. Keep a durable cross-day replay journal. Exercise the queue and process boundaries under review before claiming end-to-end protection.

## Reconciliation rehearsal

The batch test reloads the persisted ledger after an unknown reply and a simulated interruption inside the adapter. Both retain a same-day marker with no debit. Repeated review must leave the file unchanged. Across the full sequence only the confirmed order contributes to the final per-asset totals.

A marker alone cannot distinguish a rejection from a lost acknowledgement. A different ledger day hides prior markers, as the test demonstrates. Quarantine unresolved work across midnight. A future independent journal must bind the tenant, venue, both action hashes and original ledger day, persist before contact and reconcile authenticated leverage and order status against the durable debit. Escalate any mismatch to a human. Never infer permission to resend or refund from an absent record. Panic unwinding does not simulate power loss.

The test-only SQLite rehearsal in `test/batch-rollover.test.ts` persists a simulated attempt before any result. Tenant, venue and order identify a replay even if the ledger day or leverage changes. Reconciliation additionally matches the original day and leverage. All partial combinations remain pending. A complete simulated match is terminal and never releases the replay marker. Two database connections exercise uniqueness across writers after reopening the file.

The booleans stand for simulated evidence. They provide no authentication. This test does not integrate a signer, establish atomicity with the real ledger, simulate power loss or authorize retries. Production still needs independently authenticated receipts, crash testing and human review.
