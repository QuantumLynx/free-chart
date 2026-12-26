# Free Chart

A fast, local trading terminal that runs on your computer with **zero subscriptions, zero ads, zero `npm install`**, and **no limit on indicators per chart**.

Your watchlists, drawings, alerts, and paper trades stay on your machine as plain files in `data/`.

![Free Chart](docs/screenshots/main-chart.jpg)

---

## Quick Start

Requires **[Node.js 18+](https://nodejs.org)** (no external dependencies).

```bash
git clone https://github.com/QuantumLynx/free-chart.git
cd free-chart
node scripts/doctor.js
node scripts/launch.js
```

### Shortcuts
- **macOS:** Double-click `start.command` (or `toggle.command` to start/stop, and `stop.command` to stop).
- **Windows:** Double-click `start.bat`.
- **Linux:** Run `./start.sh`.
- **Stop anytime:** `node scripts/stop.js` or `Ctrl + C`.

---

## Features

- **Charting:** 15 chart types, unlimited indicators per chart, 13 drawing tools, custom timeframes (`7m`, `2h`, `3D`), spreads/ratios (`BTCUSDT/ETHUSDT`), and up to 16 synced charts.
- **Research & Screening:** Stock **Snapshot** (price, volume vs. 30D avg, day/52W range, quarterly income chart, 1W–1Y performance), **Financials** (income, balance sheet, cash flow, ratios), **News**, **Calendars** (economic, earnings, dividends), **Seasonals**, **Screener**, and **Heatmap** (by sector or asset class).
- **Trading & Testing:** Multi-condition **Alerts** (price, indicators, trendlines, watchlists, webhooks), **Strategy Tester** with quant checks, **Bar Replay** (`0.5x–10x`), and **Paper Trading**.
- **Custom Indicators:** Write JavaScript indicators in `custom/` using Pine-compatible `ta.*` helpers (including custom watermarks, signals, and candle colors).

<details>
<summary>Full feature list</summary>

- **15 chart types:** Candles, hollow candles, bars, Heikin Ashi, line, line with markers, step, area, baseline, columns, Renko, line break, range bars, Kagi, Point & Figure.
- **89 built-in indicators:** Moving averages, RSI, MACD, Bollinger Bands, Ichimoku, Supertrend, VWAP & anchored VWAP, volume profiles (session, visible, fixed range), ADX, pivots, candlestick patterns, and indicators-on-indicators across timeframes.
- **Quick actions:** Hover over the price axis for the `+` menu (or right-click anywhere on the chart) to add alerts, draw horizontal lines, or reset/fit the chart.
- **Split right sidebar:** Resizable upper panel (Watchlists & Alerts) and lower panel (Snapshot, News & Calendar), plus a toolbar toggle to show/hide the sidebar.
- **Export & Themes:** Light/dark themes, PNG chart snapshots, and customizable CSV exports.

</details>

---

## Market Data & Optional Keys

Public market feeds work out of the box with automatic fallbacks:

| Market | Free Public Sources |
|---|---|
| **US Stocks & ETFs** | Yahoo Finance (live quotes & history), Nasdaq |
| **Crypto & Perps** | Binance, Coinbase, Kraken, Bybit |
| **Forex & Metals** | Yahoo Finance, Kraken |
| **Futures & Indices** | Yahoo Finance (10m delayed for CME futures) |

### Optional API Keys (`data/feeds.json`)

For deeper US intraday history or exchange-specific feeds, create `data/feeds.json` locally (ignored by git):

```json
{
  "finnhub": { "apiKey": "..." },
  "alpaca":  { "keyId": "PK...", "secretKey": "...", "feed": "iex" },
  "polygon": { "apiKey": "..." },
  "oanda":   { "token": "...", "account": "practice" },
  "finviz":  { "apiKey": "..." }
}
```

- **Finnhub (optional):** Live WebSocket quotes (up to 50 active US stock/ETF slots) + rate-limited REST fallback (55 calls/min cap).
- **Alpaca:** Free paper-trading key gives live US stock/ETF prices on the IEX feed (`"feed": "sip"` for paid full-market feed) and handles overflow slots 51–80.
- **Polygon (Massive):** US stocks & CME futures.
- **OANDA:** Forex & metals.
- **Finviz (Elite, optional):** Enriches Snapshot, Financials, Screener, and Heatmap with Finviz ratios and fundamentals when a Finviz Elite auth token is provided.

---

## Telegram Alerts

1. In Telegram, open **@BotFather**, send `/newbot`, and copy the bot token.
2. Create a Telegram channel for your alerts. Open the channel's **Administrators** settings and add the bot as an administrator with permission to **Post Messages**.
3. In Free Chart, open the **Alerts** panel and click **Telegram**.
4. Enter the bot token and the channel: `@channelname` for a public channel, or the numeric channel ID (usually starting with `-100`) for a private channel.
5. Click **Send test message**, then check **Send all triggered alerts to Telegram** and click **Save**.

For a private channel, you can find its ID by posting a message in the channel after adding the bot, then calling the Telegram Bot API's `getUpdates` method with your bot token and reading `channel_post.chat.id`.

Telegram notifications are off by default. When enabled, every triggered alert, including watchlist alerts, is sent by the server even if the browser is closed. Existing browser notifications and per-alert webhooks continue to work. The Alerts **Log** shows whether each Telegram message was sent or failed.

The bot token is stored on the server in `data/telegram.json` (or in `QT_DATA_DIR`, if set), which is ignored by git by default. The app never returns the saved token to the browser. Leave the token field blank to keep the saved token, or click **Remove settings** to delete it.

## Custom Indicators & Local API

- **Custom indicators:** See [`docs/custom-indicators.md`](docs/custom-indicators.md) and [`docs/indicator-template.js`](docs/indicator-template.js).
- **HTTP API & examples:** See [`docs/api.md`](docs/api.md) and `examples/` (Python & Rust).
- **Tests:** Run `npm test` to execute the offline test suite.
