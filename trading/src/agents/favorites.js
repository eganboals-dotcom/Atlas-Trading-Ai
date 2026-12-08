// Favorites, paper (from scripts/becker-edge.py after its lookahead fix, 2026-12-07): in politics and economics markets open
// more than a week, 80-99c favorites won more often than their price said, after the taker fee and 2c slippage, on events settled
// June to November 2025. About 79 events back it, so this is a paper test, not evidence. One contract a market, held to settlement.
import { sideTrade } from '../takers.js';

const WEEK_MS = 7 * 86400000, HORIZON_MS = 90 * 86400000; // the check period saw only events settling within months of a trade
// The edge test's categories, in its order: a series that matches crypto, markets or weather first is not politics-econ.
const EARLIER = /^(KX)?(BTC|ETH|SOL|XRP|DOGE|INX|NASDAQ|SP500|WTI|GOLD|USDJPY|EURUSD|TNOTE|HIGH|LOW|RAIN|SNOW|TEMP|HURR|TORNADO)/;
const POLITICS_ECON = /^(KX)?(PRES|POPVOTE|ECMOV|SENATE|HOUSE|GOV|MAYOR|FED|CPI|GDP|PAYROLLS|UNEMP|RATECUT|SHUTDOWN|TRUMP|CABINET|SCOTUS|APPROVE|ELECTION|EC[A-Z])/;
export const isPoliticsEcon = series => !EARLIER.test(series ?? '') && POLITICS_ECON.test(series ?? '');
export const seriesOfMarket = m => (m.event_ticker ?? m.ticker ?? '').split('-')[0];

// The favorite side of one open market with fresh prices, or null: politics-econ, open over a week, 1,000+ traded so far,
// expiring within 90 days, the side's ask from 80c up to 99c, and at least one contract offered there.
export function favoriteTrade(m, { now = Date.now(), feeRate = 0.07, feeMultiplier = 1, minVolume = 1000 } = {}) {
  if (!isPoliticsEcon(seriesOfMarket(m)) || !(now - Date.parse(m.open_time) > WEEK_MS) || !(now < Date.parse(m.close_time)) || !(Date.parse(m.expected_expiration_time ?? m.close_time) - now <= HORIZON_MS)
    || !(Number(m.volume_fp) >= minVolume)) return null;
  const book = { yesBid: Number(m.yes_bid_dollars ?? 0), yesAsk: Number(m.yes_ask_dollars ?? 1), fee_multiplier: feeMultiplier };
  for (const side of ['yes', 'no']) {
    const t = sideTrade(side, book, feeRate), offered = Number(side === 'yes' ? m.yes_ask_size_fp : m.yes_bid_size_fp);
    if (t.price >= 0.8 && t.price < 1 && offered >= 1) return { ...t, offered };
  }
  return null;
}
