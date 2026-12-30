// The paper test's split: the shares, the nightly rebalance (scripts/rebalance.js) and the tally (scripts/paper-portfolio.js).
// Budgets live in data/paper/budgets.jsonl, one row per rebalance; an agent started with --budget=split reads the latest row on
// every pass (budgetOf), so a rebalance needs no restart. Paper only; no orders.
import { existsSync, readFileSync } from 'node:fs';
import { openLedger, PAPER_DIR } from './paper.js';
import { rewardTotals } from './agents/reward-maker.js';
import { budgetedFills, quoteSizeFor } from './mm.js';
import { readResearch } from './report.js';
import { projectPath } from './files.js';

// Reset on Nov 15, 16:19 UTC to $10,000 and no P&L, everyone counting from then; the results from Nov 12 on are in
// data/archive/reset-2026-11-15T1619. Quoting counts from SWITCH.
export const START = Date.parse('2026-11-15T16:19:32Z'), SWITCH = START;
// The bankroll was $2,000 until Nov 14, 02:45 UTC and $10,000 since. The shares follow the review
// in README: quoting at 10 contracts needs about $2,800 (since Nov 14, taken from game-watch, which never used more than $3,066), score-watch joins with $300, station-watch rarely finds a trade live, 7.5%
// stays in reserve, and the rest goes to game-watch, whose books hold far more than its old 25-contract cap. Reward-maker runs
// outside the split until its rewards are shown to beat its fills. Since Nov 20: quoting never held more than $2,089 while game-watch
// and score-watch ran into their budgets, so quoting drops to 5 contracts a quote and $1,300 and the rest goes to those two (README).
// The reserve's $750 went to them too; it stays at $0 and only holds cash a rebalance frees when no agent filled its budget.
export const BASE = 10000, SPLIT = { 'game-watch': 7550, quoting: 1300, 'score-watch': 1050, 'station-watch': 100, reserve: 0 };
// Agents taken out of the split, and when. From then on they get no money, and their share waits in the reserve. SPLIT keeps the share
// they had, so every day before is still counted as it ran. Delete a line to bring one back. Quoting left on Dec 30: −$187 on 3,067 fills
// since the reset, on a tally that already assumes it is first in line for every fill. That is a call on its live record alone, since its
// history test still shows a profit (README, "Retired on Dec 30").
export const RETIRED = { quoting: Date.parse('2026-12-30T00:00:00Z') };
const retired = (agent, t) => t >= (RETIRED[agent] ?? Infinity);
// An agent that joins after START counts its P&L and cash from then (score-watch joined on Nov 14, before the reset).
export const JOINED = {};
// Quoting's contracts a quote at time t (for a ticker, when given): each budgets row records mm.quoteSize and mm.seriesSizes; 5
// before rows carried a size.
// The series sizes come from the last row that recorded any, so a row written by a rebalance started before they existed does
// not drop them.
const seriesSizesAt = (rows, t) => rows.filter(r => r.time <= t && r.seriesSizes).at(-1)?.seriesSizes;
export function quoteSizeAt(rows, t, ticker) {
  return quoteSizeFor({ quoteSize: rows.filter(r => r.time <= t).at(-1)?.quoteSize ?? 5, seriesSizes: seriesSizesAt(rows, t) }, ticker);
}
const MOVABLE = ['game-watch', 'quoting', 'station-watch', 'score-watch'], DAY_MS = 86400000;
export const BUDGETS = `${PAPER_DIR}/budgets.jsonl`, HELD = `${PAPER_DIR}/held.jsonl`;

const readRows = path => existsSync(projectPath(path)) ? readFileSync(projectPath(path), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
export const budgetRows = () => readRows(BUDGETS), heldRows = () => readRows(HELD);
// An agent's budget at time t: the last rebalance at or before t, or its SPLIT share before the first. Nothing once it is retired.
export const budgetAt = (rows, agent, t = Date.now()) => retired(agent, t) ? 0 : rows.filter(r => r.time <= t).at(-1)?.budgets?.[agent] ?? SPLIT[agent];
export const budgetOf = agent => budgetAt(budgetRows(), agent);

// The nightly rebalance. The bankroll (BASE plus every agent's P&L since START) is split by SPLIT's shares. With at least minDays
// of cash-held samples, an agent whose cash held never came within 90% of its budget in the last lookbackDays keeps 125% of its
// peak (at least a quarter of its share), and the cash it frees goes to the agents that did reach 90%, in proportion to their
// shares; with none, it stays in the reserve. An agent cut one night gets its full share back once it fills the smaller budget.
export function rebalance({ bankroll, previous = SPLIT, samples = [], now = Date.now(), minDays = 3, lookbackDays = 7 }) {
  const scale = bankroll / BASE, target = Object.fromEntries(Object.entries(SPLIT).map(([a, s]) => [a, s * scale]));
  for (const a of MOVABLE) if (retired(a, now)) { target.reserve += target[a]; target[a] = 0; }
  const recent = samples.filter(s => s.time > now - lookbackDays * DAY_MS), span = recent.length ? (now - recent[0].time) / DAY_MS : 0;
  const budgets = { ...target }, round = () => Object.fromEntries(Object.entries(budgets).map(([a, b]) => [a, Math.round(b * 100) / 100]));
  if (span < minDays) return { budgets: round(), notes: [`${span.toFixed(1)} days of cash samples, ${minDays} needed: shares only`] };
  const starved = [], notes = [];
  let freed = 0;
  for (const a of MOVABLE) {
    if (retired(a, now)) continue;
    const peak = recent.reduce((m, s) => Math.max(m, s.held?.[a] ?? 0), 0), cap = previous[a] ?? target[a];
    if (peak >= 0.9 * cap) { starved.push(a); continue; }
    budgets[a] = Math.min(target[a], Math.max(1.25 * peak, 0.25 * target[a]));
    freed += target[a] - budgets[a];
    notes.push(`${a} peaked at $${peak.toFixed(0)} of $${cap.toFixed(0)}`);
  }
  const weight = starved.reduce((w, a) => w + target[a], 0);
  if (weight > 0) for (const a of starved) budgets[a] += freed * target[a] / weight;
  else budgets.reserve += freed;
  if (freed > 0) notes.push(`$${freed.toFixed(0)} moved to ${starved.length ? starved.join(', ') : 'the reserve'}`);
  return { budgets: round(), notes };
}

// One ledger agent's trades since START (or since it joined), settled P&L and the cash its open trades hold.
function ledgerRow(agent, budget) {
  const ledger = openLedger(agent), trades = ledger.trades.filter(t => t.time >= (JOINED[agent] ?? START));
  const settled = trades.filter(t => ledger.settled.has(t.ticker)), pnl = settled.reduce((a, t) => a + ledger.settled.get(t.ticker), 0);
  const open = trades.filter(t => !ledger.settled.has(t.ticker)).reduce((a, t) => a + (t.price + t.fee) * (t.contracts ?? 1), 0);
  return { agent, budget, trades: trades.length, contracts: trades.reduce((a, t) => a + (t.contracts ?? 1), 0), settled: settled.length, pnl, open };
}
// Agents that run beside the split with money of their own: counted in the total, kept out of the rebalance.
// poly-signal's budget is the --budget=500 Start engine gives it (src/dashboard-runner.js).
const POLY_BUDGET = 500, dollars = x => (x < 0 ? '−$' : '$') + Math.abs(x).toFixed(2);
function rewardRow(now) {
  const state = readResearch('data/paper/reward-maker-state.json', {});
  const fills = readRows('data/paper/reward-maker-fills.jsonl').filter(f => f.time >= START), t = rewardTotals(state, fills, now);
  return { agent: 'reward-maker', budget: null, trades: t.fills, contracts: t.contracts, settled: t.settledMarkets, pnl: t.settledPnl + t.accrued, open: t.cash, outside: true,
    note: `outside the split; rewards ${dollars(t.accrued)} accrued (paid when a program ends with $1 or more) plus ${dollars(t.settledPnl)} on settled fills` };
}

// What each agent made since START and the cash it holds now, under the budgets in force at each moment.
export function tally(now = Date.now()) {
  const rows = budgetRows(), current = agent => budgetAt(rows, agent, now);
  const out = ['game-watch', 'station-watch', 'score-watch'].map(agent => ledgerRow(agent, current(agent)));
  const fills = readRows('data/maker/quoting-fills.jsonl').filter(f => f.time >= SWITCH), size = quoteSizeAt(rows, now);
  const q = budgetedFills(fills, (t, ticker) => quoteSizeAt(rows, t, ticker), t => budgetAt(rows, 'quoting', t), readResearch('data/maker/settlements.json', {}), { now });
  const larger = (seriesSizesAt(rows, now) ?? []).map(s => ` (${s.size} on ${s.label ?? s.pattern})`).join('');
  out.push({ agent: 'quoting', retired: retired('quoting', now), budget: current('quoting'), trades: q.taken, contracts: q.contracts, settled: q.settledFills, pnl: q.settledPnl, open: q.held,
    note: `learned policy at ${size} a quote${larger}, since ${new Date(SWITCH).toISOString().slice(0, 16)}; ${q.skipped} fills skipped for cash; first in line (an upper bound)` });
  const splitTotal = out.reduce((a, r) => a + r.pnl, 0);
  out.push({ ...ledgerRow('poly-signal', POLY_BUDGET), outside: true, note: 'outside the split, with its own paper budget' }, rewardRow(now));
  // total counts every agent, the two outside the split included; the rebalance sizes the split by splitTotal alone.
  return { rows: out, total: out.reduce((a, r) => a + r.pnl, 0), splitTotal, reserve: current('reserve') };
}
