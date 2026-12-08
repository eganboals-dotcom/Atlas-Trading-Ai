// Favorites, live on paper: every --every-minutes (15) it lists Kalshi's open events, reads fresh prices for politics and econ
// markets open over a week with 1,000+ traded and expiring within 90 days, and buys the 80-99c side once per market, one contract, held to settlement
// (src/agents/favorites.js). Department switches on the leaderboard turn their markets off. Trades go to data/paper/favorites.jsonl.
// No orders: the agent is not in config/trading.local.json.
//   node scripts/favorites-watch.js [--every-minutes=15] [--once]
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchMarkets, fetchOpenEvents, fetchSeries, getJson } from '../src/kalshi.js';
import { favoriteTrade, isPoliticsEcon, seriesOfMarket } from '../src/agents/favorites.js';
import { departmentOf, loadDepartments, readSwitches } from '../src/departments.js';
import { beat } from '../src/heartbeat.js';
import { downloadBusy, openLedger } from '../src/paper.js';
import { readResearch } from '../src/report.js';

const option = (name, fallback) => process.argv.find(a => a.startsWith(`--${name}=`))?.split('=')[1] ?? fallback;
const flag = name => process.argv.includes(`--${name}`);
const everyMs = Number(option('every-minutes', 15)) * 60000, feeRate = readResearch('config/scan.json', {}).feeRate ?? 0.07;
const AGENT = 'favorites', WEEK_MS = 7 * 86400000, DAY_MS = 86400000;
const say = fields => console.log(JSON.stringify({ time: new Date().toISOString(), ...fields }));
const warn = fields => console.error(JSON.stringify({ time: new Date().toISOString(), ...fields }));
const checkIn = (state, detail) => { try { beat(AGENT, state, detail, { nextWithinMs: 2 * everyMs }); } catch (error) { warn({ heartbeat: error.message }); } };
const money = x => (x < 0 ? '−$' : '$') + Math.abs(x).toFixed(2);
const ledger = openLedger(AGENT), taken = new Set(ledger.trades.map(t => t.ticker));
let fees = { at: 0, bySeries: new Map() };
const paced = async url => { await sleep(300); return getJson(url); }; // about 3 requests a second, beside the other live agents

async function pass() {
  const now = Date.now(), departments = loadDepartments(), switches = readSwitches(departments);
  if (!flag('force') && downloadBusy()) { checkIn('waiting', 'Waiting for the history download'); return; }
  if (now - fees.at >= DAY_MS) {
    try { fees = { at: now, bySeries: new Map((await fetchSeries()).map(s => [s.ticker, s.fee_multiplier ?? 1])) }; } catch (error) { warn({ series: error.message }); }
  }
  try { await ledger.settleDue((t, at) => at > Date.parse(t.expiry ?? t.closes)); } catch (error) { warn({ settle: error.message }); }
  const listed = (await fetchOpenEvents({ load: paced })).flatMap(e => (e.markets ?? []).map(m => ({ event_ticker: e.event_ticker, ...m })));
  const due = listed.filter(m => !taken.has(m.ticker) && isPoliticsEcon(seriesOfMarket(m)) && Number(m.volume_fp) >= 1000
    && now - Date.parse(m.open_time) > WEEK_MS && switches[departmentOf(seriesOfMarket(m), departments)] !== false);
  let take = 0;
  for (let i = 0; i < due.length; i += 50) {
    let fresh = [];
    try { fresh = await fetchMarkets(due.slice(i, i + 50).map(m => m.ticker)); } catch (error) { warn({ books: error.message }); continue; }
    for (const m of fresh) {
      const series = seriesOfMarket(m), t = favoriteTrade(m, { now: Date.now(), feeRate, feeMultiplier: fees.bySeries.get(series) ?? 1 });
      if (!t || taken.has(m.ticker)) continue;
      ledger.record({ time: Date.now(), ticker: m.ticker, league: series, department: departmentOf(series, departments), game: `favorite ${t.side}`,
        start: null, side: t.side, price: t.price, fee: t.fee, edge: null, fair: null, books: null, offered: t.offered, contracts: 1,
        closes: m.close_time, expiry: m.expected_expiration_time ?? m.close_time });
      taken.add(m.ticker); take++;
    }
  }
  const open = ledger.open().length;
  checkIn('waiting', `${listed.length} open markets, ${due.length} politics-econ open over a week, ${take} new paper trades; `
    + `${ledger.trades.length} so far, ${open} open, ${ledger.settled.size} settled, ${money(ledger.pnl())}`);
  say({ listed: listed.length, due: due.length, take, trades: ledger.trades.length, open, settled: ledger.settled.size, pnl: ledger.pnl(), ms: Date.now() - now });
}

say({ started: true, everyMinutes: everyMs / 60000 });
for (;;) {
  const started = Date.now();
  try { await pass(); } catch (error) { warn({ error: error.message }); checkIn('error', error.message); }
  if (flag('once')) break;
  await sleep(Math.max(0, everyMs - (Date.now() - started)));
}
