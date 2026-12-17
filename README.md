# Tide Table — Free Solana Hourly Bars Sprint II

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/prisma-ui/solana-hourly-ii-dec17/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/prisma-ui/solana-hourly-ii-dec17/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A cross-sectional momentum rotator for hourly Solana bars: it holds the four strongest trending symbols near the 25% weight cap, rank-weighted, and steps aside to cash when breadth collapses.
Slow rebalancing keeps fees small, trailing stops cap drawdown, and the rotation clears the minimum-trades guardrail while aiming to beat buy-and-hold.

## Run

Node 22.18 or later, no dependencies. The bot reads a hello line then hourly bar batches as newline JSON on stdin and replies to every batch with its orders, which fill at the next bar's open.

```sh
node main.ts
```
