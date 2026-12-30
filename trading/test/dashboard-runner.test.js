import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { fork } from 'node:child_process';
import { PROJECT_ROOT } from '../src/files.js';
import { PAPER_AGENTS, createDashboardRunner } from '../src/dashboard-runner.js';

test('one owned process, results over IPC, stop waits for exit, restart is explicit', async () => {
  let launches = 0, child;
  const runner = createDashboardRunner({ agents: [], launch: () => {
    launches++;
    child = new EventEmitter(); child.connected = true;
    child.send = message => { assert.equal(message.type, 'stop'); setImmediate(() => child.emit('exit', 0)); };
    child.kill = () => { throw new Error('Should stop over IPC'); };
    return child;
  } });
  assert.equal(runner.snapshot().running, false);
  runner.start(); runner.start();
  assert.equal(launches, 1);
  child.emit('message', { type: 'mode', mode: 'rest' });
  child.emit('message', { type: 'round', round: { tier: 'full', at: '2026-11-07T08:00:00Z', events: 42, watchList: ['A'], errors: [] },
    state: { open: { x: { id: 'x' } } } });
  assert.equal(runner.snapshot().events, 42);
  assert.equal(runner.snapshot().hitCount, 1);
  const first = runner.stop(), second = runner.stop();
  runner.start(); assert.equal(launches, 1);
  await Promise.all([first, second]);
  assert.equal(runner.snapshot().running, false);
  runner.start(); assert.equal(launches, 2);
  await runner.stop();
});

test('unexpected exit leaves scanner stopped instead of restarting', () => {
  const child = new EventEmitter();
  const runner = createDashboardRunner({ agents: [], launch: () => child });
  runner.start(); child.emit('exit', 1);
  assert.equal(runner.snapshot().running, false);
  assert.match(runner.snapshot().error, /unexpectedly/);
});

test('real dashboard scanner starts on IPC and exits on stop or parent disconnect without market access', async t => {
  const preload = 'data:text/javascript,' + encodeURIComponent("globalThis.fetch = async () => { throw new Error('network disabled for test'); };");
  for (const disconnect of [false, true]) {
    let child;
    const runner = createDashboardRunner({ agents: [], launch: () => {
      child = fork('scripts/kalshi-gameday.js', ['--dashboard', '--feed', '--out=work/dashboard-process-test'], {
        cwd: PROJECT_ROOT, windowsHide: true, execArgv: ['--import', preload],
        env: { ...process.env, KALSHI_KEY_ID: '', KALSHI_KEY_PATH: '' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc']
      });
      return child;
    } });
    runner.start();
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const mode = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
    assert.equal(mode[0].type, 'mode'); assert.equal(mode[0].mode, 'rest');
    if (disconnect) {
      const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
      child.disconnect();
      assert.equal((await exit)[0], 0);
    } else await runner.stop();
    assert.equal(runner.snapshot().running, false);
    assert.equal(child.exitCode, 0);
  }
});

test('Start engine also starts every paper agent once, Stop stops them, and an agent that dies is reported, not restarted', async () => {
  const scanner = new EventEmitter(); scanner.connected = true;
  scanner.send = () => setImmediate(() => scanner.emit('exit', 0));
  const launched = [];
  const fake = name => { const p = new EventEmitter(); p.exitCode = null; p.kill = () => { p.exitCode = 0; setImmediate(() => p.emit('exit', 0)); }; launched.push([name, p]); return p; };
  const runner = createDashboardRunner({ launch: () => scanner, launchAgent: fake });
  runner.start(); runner.start();
  assert.deepEqual(launched.map(([name]) => name), PAPER_AGENTS.map(([name]) => name));
  for (const agent of ['game-watch', 'station-watch', 'score-watch']) assert.ok(PAPER_AGENTS.find(([name]) => name === agent)[1].includes('--budget=split'));
  assert.ok(PAPER_AGENTS.find(([name]) => name === 'game-watch')[1].includes('--player-min-price=0.98')); // a discount on a decided player market is a review being priced
  assert.ok(PAPER_AGENTS.find(([name]) => name === 'game-watch')[1].includes('--player-contracts=50'));
  assert.ok(PAPER_AGENTS.find(([name]) => name === 'game-watch')[1].includes('--contracts=400'));
  for (const name of ['game-watch', 'station-watch', 'score-watch', 'poly-signal']) for (const arg of ['--daily-loss=off', '--loss-pause=off'])
    assert.ok(PAPER_AGENTS.find(([n]) => n === name)[1].includes(arg), `${name} ${arg}`); // paper runs never pause for a day
  assert.ok(PAPER_AGENTS.find(([name]) => name === 'score-watch')[1].includes('--skip=soccer'));
  assert.ok(PAPER_AGENTS.some(([name]) => name === 'rebalance'));
  assert.equal(runner.snapshot().agents.length, PAPER_AGENTS.length);
  assert.ok(!PAPER_AGENTS.some(([name]) => name === 'longshot-watch')); // off: it fails its history test
  const [, dying] = launched.find(([name]) => name === 'reward-maker');
  dying.exitCode = 1; dying.emit('exit', 1);
  assert.equal(runner.snapshot().agents.includes('reward-maker'), false);
  assert.match(runner.snapshot().agentErrors[0], /reward-maker exited/);
  await runner.stop();
  assert.deepEqual(runner.snapshot().agents, []);
  assert.ok(launched.every(([, p]) => p.exitCode !== null));
});
