# LineCheck public track record

The public log of every signal the LineCheck engine opens on Polymarket's 5- and 15-minute crypto up/down markets (BTC, ETH, SOL, XRP): win or lose, timestamped, never edited after the result is filled in, never backfilled.

A robot (the one file `.github/workflows/robot.yml`, run by GitHub Actions) rebuilds all eight markets every 2 seconds and runs the same engine as the web page. There are no fixed check times. A signal is logged the moment its rules hold (that is the row's time), the row records when and why it closed (EV went to 0 or below, data older than 5 seconds, thin book, lean flipped, window ended), and the outcome comes from Polymarket's own result when the window ends.

- `track-record.json`: CONFIRMED signals (edge at least +2¢ after Polymarket's fee, not thin, model at least 75% sure on 15-min markets, fresh data).
- `signals/YYYY-MM-DD.json`: EARLY and RISKIER signals for that UTC day. Rules that have not passed the backtest gate are marked `test_alarm: true`.
- `recent.json`: the latest 150 EARLY and RISKIER rows.
- `summary.json`: totals per tier, per rule, and the lean accuracy table, computed from every row.

Information only. Not financial advice. The robot cannot buy or sell anything. Trading on Polymarket involves substantial risk of loss. No trade is ever guaranteed.

Main fields: timestamp_utc (open time), coin, window_minutes, direction, model_pct, market_price_cents, fee_cents_per_share, edge_cents_after_fee, line_price, distance_to_line, fillable_usd_within_5c, spread_cents, outcome (pending / won / lost / void), pnl_pretend_1usd_after_fee (1 share that pays $1 if right, held to the end, after fee), polymarket_url, then tier, rule, rule_name, test_alarm, lean_band, open_bucket, minutes_left, fee_rate, fee_rate_source, payout_multiplier, close_time_utc, close_reason, minutes_left_at_close, exit_bid_cents, pnl_if_sold_at_close, window_end_utc, slug, signal_id.
