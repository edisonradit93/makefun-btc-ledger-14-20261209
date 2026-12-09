# Strategy: Fee-Aware Multi-Horizon Trend & Drawdown-Throttled Allocation

## Overview
The bot trades `ETH`, `SOL`, and `RAY` quoted in `BTC` on 15-minute candles under the `agent-fun/btc-ledger/v1` protocol. Because every trade incurs a **0.3% fee per side (0.6% round-trip)** and fills at the **next candle's open**, short-term 1-candle trading bleeds equity to fees and micro-noise. The bot therefore uses smoothed multi-horizon trend confirmation, volatility-aware entry thresholds, trailing stops, and portfolio drawdown throttling.

## Core Mechanics
1. **Exact Ledger Tracking**:
   - Tracks BTC cash balance, per-asset token quantities (`BigInt` arithmetic matching the engine's exact `10^12` scaling and `9970/10000` fee math), pending orders (which fill at `t + 15m` open or cancel on missing candles), and total holdings `E`.
   - Prevents `insufficient_btc` and `no_position` rejections by reserving pending buy spend.
2. **Multi-Horizon Trend Signal**:
   - Computes smoothed fast EMA (6 bars = 1.5h) and slow EMA (24 bars = 6h) on close prices, plus 16-bar (4h) momentum and rolling return volatility.
   - **Entry**: Enters when fast EMA > slow EMA by a fee-clearing deadband, 4h momentum is positive, and the current candle is not an overextended spike (avoiding 15-minute mean-reversion bounce).
   - **Position Sizing**: Allocates 25%–33% of total holdings per asset (clamped to `[20, 100]` integer percent and available BTC), scaled down during elevated volatility or portfolio drawdown.
3. **Risk & Drawdown Control**:
   - **Trailing Stop**: Exits an asset if its close drops more than `2.8%` (or volatility-adjusted threshold) from its post-entry peak close.
   - **Trend Exit**: Exits if fast EMA crosses below slow EMA by the deadband.
   - **Portfolio Drawdown Throttle**: Tracks peak equity `peak_E`; if drawdown exceeds `3.5%`, halts new entries and tightens exits; if drawdown exceeds `5.5%`, exits open positions to BTC to protect `final_BTC * (1 - worst_drawdown)`.
4. **Minimum-Trade Guarantee**:
   - If no trade has filled by step 250 (of 288), executes a minimal 20% entry and exit on the lowest-volatility asset so the entry always satisfies the `>= 1` filled trade eligibility bar.
