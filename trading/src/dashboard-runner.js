import { fork, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { PROJECT_ROOT, projectPath } from './files.js';

// The paper agents Start engine runs beside the scanner, as [script name, arguments]; each logs to data/paper/<name>.log and
// <name>.err.log. Paper only; none places an order. Game-watch's cap is 4% of the $10,000 bankroll in dollars on team markets
// (one wrong call costs the cap; 2% until Nov 15, when 12 of 230 buys were cut by it) and 100 on player markets (50 until Nov 14), where stat corrections reverse buys; player buys
// need 98¢ or more, since a discount on a decided player market is the market pricing a review. The loss breaker's two 24-hour
// pauses (a day's losses past --daily-loss, and a series and side after a loss) are off for every paper agent since Nov 15, so a
// loss never costs a day of paper trades; they go back on (game-watch --daily-loss=300, score-watch 50, station-watch 25) before
// any real order. The cap goes back to 50 if 98¢ player buys run worse than 1 full loss in 53: on 2026-12-07 they stood at 17 in 799
// (1 in 47, −$22 settled; team buys under 98¢ made +$127), so the player cap is 50. Reward-maker runs outside the
// split until its rewards beat its fills. Poly-signal (Kalshi winners priced off Polymarket US) runs
// outside the split on its own $500 until its live results and offered sizes say how much it can carry. Longshot-watch is off: the favorite-longshot fade fails on four years of data and lost live.
// Score-watch's cap went from 50 to 100 on 2026-12-07: 52 of 216 buys hit 50 with more offered (median 200), and the capped
// buys settled +$72 on 45. The split budget still bounds what it holds.
// Score-watch stopped buying soccer on 2026-12-30: goals taken back by a review cost it $142 since Nov 15 and $213 before, while its
// tennis and table tennis buys hadn't lost once. It still logs soccer scores, so a better rule can be tested later.
// Favorites-watch (80-99c politics-econ favorites, the one cell family the fixed edge test kept) runs outside the split, one contract a market.
const NO_PAUSE = ['--daily-loss=off', '--loss-pause=off'];
export const PAPER_AGENTS = [['game-watch', ['--budget=split', '--contracts=400', '--player-contracts=50', '--player-min-price=0.98', ...NO_PAUSE]], ['station-watch', ['--budget=split', '--contracts=10', ...NO_PAUSE]],
  ['reward-maker', ['--size=25', '--markets=12']], ['score-watch', ['--budget=split', '--contracts=100', '--skip=soccer', ...NO_PAUSE]],
  ['poly-signal', ['--budget=500', '--contracts=25', ...NO_PAUSE]], ['favorites-watch', []], ['rebalance', []]];
function spawnAgent(name, args) {
  mkdirSync(projectPath('data/paper'), { recursive: true });
  const out = openSync(projectPath(`data/paper/${name}.log`), 'a'), err = openSync(projectPath(`data/paper/${name}.err.log`), 'a');
  // PASCAL_ORDERS=1 lets the agent send its trades as orders, when config/trading.local.json switches that on (src/order-router.js).
  try { return spawn(process.execPath, [`scripts/${name}.js`, ...args], { cwd: PROJECT_ROOT, windowsHide: true, stdio: ['ignore', out, err], env: { ...process.env, PASCAL_ORDERS: '1' } }); }
  finally { closeSync(out); closeSync(err); } // the child keeps its own handles
}

// Owns the processes Start engine starts: the market-data loop (also the quoting engine's paper loop, in data/maker) and the paper agents.
// The scanner's errors go to data/maker/gameday.err.log, so one that exits at start says why.
function launchScanner() {
  mkdirSync(projectPath('data/maker'), { recursive: true });
  const err = openSync(projectPath('data/maker/gameday.err.log'), 'a');
  try { return fork('scripts/kalshi-gameday.js', ['--dashboard', '--feed', '--until=never', '--out=data/maker'], { cwd: PROJECT_ROOT, windowsHide: true, stdio: ['ignore', 'ignore', err, 'ipc'] }); }
  finally { closeSync(err); }
}
export function createDashboardRunner({ launch = launchScanner, agents = PAPER_AGENTS, launchAgent = spawnAgent } = {}) {
  let child = null, stopping = null;
  const running = new Map(); // agent name -> its process
  let data = { running: false, phase: 'idle', hits: [], hitCount: 0, near: [], tracked: [], errors: [], events: 0, markets: 0, agentErrors: [] };
  const snapshot = () => ({ ...data, running: child !== null, phase: stopping ? 'stopping' : data.phase, agents: [...running.keys()] });
  function startAgents() {
    for (const [name, args] of agents) {
      if (running.has(name)) continue;
      let proc;
      try { proc = launchAgent(name, args); } catch (error) { data.agentErrors = [...data.agentErrors, `${name}: ${error.message}`]; continue; }
      running.set(name, proc);
      proc.once('exit', code => {
        if (running.get(name) !== proc) return;
        running.delete(name);
        if (!stopping) data.agentErrors = [...data.agentErrors, `${name} exited (code ${code}); see data/paper/${name}.err.log`];
      });
    }
  }
  async function stopAgents() {
    await Promise.all([...running.values()].map(proc => new Promise(resolve => {
      if (proc.exitCode !== null) return resolve();
      proc.once('exit', resolve); proc.kill();
    })));
    running.clear();
  }
  return {
    snapshot,
    start() {
      if (child) return snapshot();
      data = { ...data, phase: 'starting', startedAt: Date.now(), error: null };
      let owned;
      try { owned = launch(); }
      catch { data.phase = 'stopped'; data.error = 'Scanner could not start'; throw new Error(data.error); }
      child = owned;
      data.agentErrors = [];
      startAgents();
      owned.on('message', message => {
        if (child !== owned) return;
        if (message.type === 'mode') data = { ...data, mode: message.mode, phase: 'running' };
        if (message.type === 'round') {
          const { round, state } = message;
          const hits = Object.values(state?.open ?? {});
          data = { ...data, phase: 'running', scannedAt: Date.parse(round.at), lastRound: round,
            events: round.tier === 'full' ? round.events : data.events,
            markets: round.watchList?.length ?? round.watchSize ?? data.markets, errors: round.errors ?? [],
            near: round.near ?? data.near,
            hits: hits.slice(0, 25), hitCount: hits.length, tracked: hits.slice(0, 25) };
        }
      });
      owned.once('error', () => {
        data.error = 'Scanner could not start';
        if (!owned.pid) { child = null; data.phase = 'stopped'; }
      });
      owned.once('exit', code => {
        if (child !== owned) return;
        child = null;
        data.phase = 'stopped';
        if (code && !stopping) data.error = 'Scanner exited unexpectedly; restart to retry.';
      });
      return snapshot();
    },
    async stop() {
      if (!child) { await stopAgents(); return snapshot(); } // agents outlive a scanner that exited on its own
      if (stopping) { await stopping; return snapshot(); }
      const owned = child;
      stopping = new Promise(resolve => {
        const timer = setTimeout(() => owned.kill(), 3000);
        owned.once('exit', () => { clearTimeout(timer); resolve(); });
        if (owned.connected) owned.send({ type: 'stop' }, () => {});
        else owned.kill();
      });
      await Promise.all([stopping, stopAgents()]); stopping = null;
      return snapshot();
    }
  };
}
