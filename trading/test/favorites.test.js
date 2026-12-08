import test from 'node:test';
import assert from 'node:assert/strict';
import { favoriteTrade, isPoliticsEcon } from '../src/agents/favorites.js';

const now = Date.parse('2026-12-07T00:00:00Z'), day = 86400000;
const market = over => ({ ticker: 'KXFEDDECISION-26DEC-H0', event_ticker: 'KXFEDDECISION-26DEC', open_time: new Date(now - 10 * day).toISOString(),
  close_time: new Date(now + 5 * day).toISOString(), volume_fp: '5000', yes_bid_dollars: '0.84', yes_ask_dollars: '0.86',
  yes_ask_size_fp: '20', yes_bid_size_fp: '20', ...over });

test('categories follow the edge test: politics and econ in, crypto, markets and weather out', () => {
  assert.ok(isPoliticsEcon('KXFEDDECISION') && isPoliticsEcon('PRES') && isPoliticsEcon('KXCPI'));
  assert.ok(!isPoliticsEcon('KXBTCD') && !isPoliticsEcon('KXHIGHNY') && !isPoliticsEcon('KXNBAGAME') && !isPoliticsEcon('KXINXU'));
});

test('buys the 80-99c side of a politics-econ market open over a week, and nothing else', () => {
  assert.deepEqual({ ...favoriteTrade(market(), { now }), fee: undefined }, { side: 'yes', price: 0.86, fee: undefined, offered: 20 });
  assert.equal(favoriteTrade(market({ yes_bid_dollars: '0.10', yes_ask_dollars: '0.13' }), { now }).side, 'no');  // No at 90c
  assert.equal(favoriteTrade(market({ yes_bid_dollars: '0.50', yes_ask_dollars: '0.52' }), { now }), null);       // no favorite
  assert.equal(favoriteTrade(market({ open_time: new Date(now - 3 * day).toISOString() }), { now }), null);       // too new
  assert.equal(favoriteTrade(market({ close_time: new Date(now + 400 * day).toISOString() }), { now }), null);  // ties money up for a year
  assert.equal(favoriteTrade(market({ volume_fp: '500' }), { now }), null);                                     // too thin
  assert.equal(favoriteTrade(market({ event_ticker: 'KXBTCD-26DEC' }), { now }), null);                         // not politics-econ
  assert.equal(favoriteTrade(market({ yes_ask_size_fp: '0' }), { now }), null);                                 // nothing offered
  assert.equal(favoriteTrade(market({ yes_bid_dollars: '0.99', yes_ask_dollars: '1.00' }), { now })?.side, undefined); // 100c ask
});
