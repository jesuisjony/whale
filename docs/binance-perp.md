# Recovering Binance futures orders with `binance_perp`

Keep signing credentials in Whale's isolated venue process. The caller owns its ledger, PnL, eligibility decisions and recovery policy. The default mode is `dry_run`. Paper writes are stateless simulations. Private reads query the venue and cannot recover simulated fills.

## Submission results

Persist a unique `newClientOrderId` for each `order` or `clientAlgoId` for each `algo_order` before submitting. Whale generates an ID if omitted, but a caller that loses the entire tool response may also lose that ID. Reusing an ID does not guarantee deduplication.

Inspect the tool's top-level `status` even when MCP reports success. For live submissions that pass validation and setup, Whale returns one of these outcomes.

| Status | Meaning | Caller action |
| --- | --- | --- |
| `sent` | Whale received a matching `order` or confirmed a new `algoOrder`. | Inspect the nested venue status and ID. Acknowledgement alone does not establish a fill. |
| `rejected` | The venue rejected the request or returned inactive protection. | Inspect `reason` and the submitted client ID. Check exposure before deciding how to proceed. |
| `unknown` | Whale could not confirm the outcome. The response includes the submitted client ID. | Reconcile before any retry. Treat protection as unconfirmed. |

`broadcast` is true for `sent` and `unknown`. A false value on `rejected` does not rule out earlier account setup changes.

## Recovery

For an ambiguous `order`, Whale makes one `get_order` lookup using `symbol` and `origClientOrderId` and never resubmits automatically. A matching acknowledgement includes `recovered: true`. After a restart, use the same lookup with the saved ID. A missing order immediately after a timeout leaves the outcome unresolved.

For `PARTIALLY_FILLED`, read `order.executedQty` and `order.avgPrice`. The remainder can still fill. Check `open_orders`, cancel outstanding entries as needed, and reconcile `position_risk.positions` and `user_trades.trades`.

For uncertain protection, match `clientAlgoId` in `open_algo_orders.orders` and refresh `position_risk`. Whale never closes automatically. If the caller chooses an emergency exit, submit an opposite-side `MARKET` order with `reduceOnly: true` using the current exposure. This skips margin and leverage changes and entry caps. The broadcast and one-way mode checks still apply. Recheck exposure and cancel obsolete protection with `cancel_algo`.
