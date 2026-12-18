import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGame, act, timeout, view, seatLimit } from '../server/games.js';
import { rankJinhua, compareJinhua } from '../server/jinhua.js';
import { chooseBotAction } from '../server/bots.js';

test('炸金花牌型大小顺序精确：豹子 > 同花顺 > 金花 > 顺子 > 对子 > 散牌，且 235 绝杀豹子', () => {
  assert.equal(seatLimit('jinhua'), 8);
  const tripsA = rankJinhua(['As', 'Ah', 'Ad']);
  const trips2 = rankJinhua(['2s', '2h', '2d']);
  const sfAKQ = rankJinhua(['As', 'Ks', 'Qs']);
  const sfA23 = rankJinhua(['Ah', '2h', '3h']);
  const flush = rankJinhua(['Kd', '9d', '4d']);
  const strAKQ = rankJinhua(['As', 'Kh', 'Qd']);
  const strA23 = rankJinhua(['As', '2h', '3d']);
  const pair = rankJinhua(['Js', 'Jh', '4c']);
  const high = rankJinhua(['As', '9h', '5d']);
  const h235 = rankJinhua(['2s', '3h', '5d']);
  const flush235 = rankJinhua(['2s', '3s', '5s']);

  assert.equal(tripsA.name, '豹子');
  assert.equal(sfAKQ.name, '同花顺');
  assert.equal(flush.name, '金花');
  assert.equal(strA23.name, '顺子');
  assert.equal(pair.name, '对子');
  assert.equal(high.name, '散牌');
  assert.equal(h235.special235, true);
  assert.equal(flush235.special235, false);

  const ordered = [tripsA, trips2, sfAKQ, sfA23, flush, strAKQ, strA23, pair, high, h235];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.ok(ordered[i].score > ordered[i + 1].score, `${ordered[i].name} should beat ${ordered[i + 1].name}`);
  }
  assert.ok(compareJinhua(h235, tripsA) > 0);
  assert.ok(compareJinhua(tripsA, h235) < 0);
  assert.ok(compareJinhua(h235, pair) < 0);
  assert.ok(compareJinhua(h235, high) < 0);
});

test('炸金花闷牌/看牌双倍成本、手牌隐私、第 2 轮比牌（平手发起方输）与孤注一掷边池清算', () => {
  const g = createGame('jinhua', ['a', 'b', 'c'], 'a', { a: 1000, b: 1000, c: 1000 });
  assert.equal(g.pot, 30);
  assert.equal(g.turn, 'b');

  assert.deepEqual(view(g, 'b').players.find(p => p.id === 'b').cards, []);
  assert.equal(view(g, 'b').options.callCost, 10);
  assert.equal(view(g, 'b').options.canCompare, false);

  act(g, 'b', { type: 'peek', seq: g.seq });
  assert.equal(g.turn, 'b');
  assert.equal(view(g, 'b').players.find(p => p.id === 'b').cards.length, 3);
  assert.equal(view(g, 'b').options.callCost, 20);
  assert.deepEqual(view(g, 'a').players.find(p => p.id === 'b').cards, []);

  act(g, 'b', { type: 'call', seq: g.seq });
  act(g, 'c', { type: 'call', seq: g.seq });
  act(g, 'a', { type: 'call', seq: g.seq });
  assert.equal(g.round, 2);
  assert.equal(g.pot, 70);

  g.players.find(p => p.id === 'b').cards = ['Ks', 'Kh', '5d'];
  g.players.find(p => p.id === 'c').cards = ['Kd', 'Kc', '5c'];
  act(g, 'b', { type: 'compare', target: 'c', seq: g.seq });
  assert.equal(g.phase, 'pk');
  assert.equal(g.pk.winner, 'c');
  assert.equal(g.pk.loser, 'b');
  assert.deepEqual(view(g, 'a').pk.fromCards, []);
  assert.equal(view(g, 'b').pk.fromCards.length, 3);
  assert.equal(view(g, 'c').pk.targetCards.length, 3);

  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.turn, 'c');
  assert.equal(view(g, 'c').options.canAllIn, true);

  act(g, 'c', { type: 'allin', seq: g.seq });
  assert.equal(g.turn, 'a');
  assert.equal(view(g, 'a').options.facingAllIn, true);
  act(g, 'a', { type: 'call', seq: g.seq });
  assert.equal(g.done, true);
  assert.equal(g.players.reduce((s, p) => s + p.stack, 0), 3000);
});

test('炸金花随机人机（2～8人含短码）全程合法且筹码绝对守恒', () => {
  for (let n = 2; n <= 8; n++) {
    const ids = [...'abcdefgh'].slice(0, n);
    for (let trial = 0; trial < 5; trial++) {
      const stacks = trial === 4
        ? Object.fromEntries(ids.map((id, i) => [id, i === 0 ? 35 : 500 + i * 250]))
        : Object.fromEntries(ids.map(id => [id, 2000]));
      const g = createGame('jinhua', ids, ids[trial % n], stacks);
      const totalChips = g.players.reduce((s, p) => s + p.startingStack, 0);
      let steps = 0;
      while (!g.done) {
        assert.ok(++steps < 500, `jinhua (${n}p) exceeded step budget`);
        if (g.phase === 'pk') {
          timeout(g);
          continue;
        }
        const action = chooseBotAction(g, g.turn);
        assert.ok(action);
        act(g, g.turn, action);
        const liveSum = g.players.reduce((s, p) => s + p.stack, 0) + (g.done ? 0 : g.pot);
        assert.equal(liveSum, totalChips);
      }
      assert.ok(g.winners.length >= 1);
      assert.equal(g.players.reduce((s, p) => s + p.stack, 0), totalChips);
    }
  }
});

async function connectClient(base, name, auth = { stacking: true, bluff: 1, blast: 1, jinhua: 1 }) {
  let res = await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password: 'password123', avatar: 2 }),
  });
  if (res.status === 409) {
    res = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password: 'password123' }),
    });
  }
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie').split(';')[0];
  const wsUrl = base.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
  const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie, Origin: base } });

  let state = null;
  let nextAckId = 1;
  const pendingAcks = new Map();
  const waiters = [];

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(state)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(state);
      }
    }
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
    ws.onmessage = e => {
      const msg = String(e.data);
      if (msg.startsWith('0')) ws.send('40' + JSON.stringify(auth));
      else if (msg === '2') ws.send('3');
      else if (msg.startsWith('40')) { clearTimeout(timer); resolve(); }
      else if (msg.startsWith('42')) {
        const [event, payload] = JSON.parse(msg.slice(2));
        if (event === 'state') { state = payload; notify(); }
        else if (event === 'table' && state && state.room?.id === payload.room?.id) {
          state = { ...state, ...payload }; notify();
        }
      } else if (msg.startsWith('43')) {
        const m = msg.match(/^43(\d+)(.*)$/);
        if (m) {
          const ackId = Number(m[1]);
          const cb = pendingAcks.get(ackId);
          if (cb) { pendingAcks.delete(ackId); cb(JSON.parse(m[2])[0]); }
        }
      }
    };
    ws.onerror = err => { clearTimeout(timer); reject(err); };
  });

  const emit = (event, body = {}) => new Promise((resolve, reject) => {
    const id = nextAckId++;
    const timer = setTimeout(() => { pendingAcks.delete(id); reject(new Error('Ack timeout ' + event)); }, 5000);
    pendingAcks.set(id, ack => { clearTimeout(timer); resolve(ack); });
    ws.send('42' + id + JSON.stringify([event, body]));
  });

  const waitFor = (pred, timeoutMs = 12000) => {
    if (state && pred(state)) return Promise.resolve(state);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('waitFor timed out')), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };

  await waitFor(s => !!s?.me);
  return { get state() { return state; }, emit, waitFor, close: () => ws.close() };
}

test('炸金花完整联机流程：初始资金配置、旧端隔离、账本筹码与人机完赛（且不再接受牛头王建房）', async () => {
  const { createApp } = await import('../server/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'jinhua-test-'));
  const app = createApp({
    dbPath: join(dir, 'club.sqlite'),
    turnMs: 3000,
    revealMs: 30,
    pulseMs: 20,
    botDelayMs: 8,
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  let host, legacy;
  try {
    host = await connectClient(base, 'JinhuaHost');
    legacy = await connectClient(base, 'OldClient', { stacking: true, bluff: 1, blast: 1 });

    // Bull is removed; legacy cannot create jinhua
    assert.equal((await host.emit('create', { type: 'bull', name: 'removed' })).ok, false);
    assert.equal((await legacy.emit('create', { type: 'jinhua', name: 'old' })).ok, false);

    // Jinhua room with 2000 -> setConfig 3000 + 2 bots
    assert.equal((await host.emit('create', { type: 'jinhua', name: '金花测试桌', pokerStack: 2000 })).ok, true);
    await host.waitFor(s => s.room?.type === 'jinhua' && s.room.ledger?.stacks[host.state.me.id] === 2000);
    assert.equal((await host.emit('setConfig', { stack: 3000 })).ok, true);
    await host.waitFor(s => s.room?.ledger?.stacks[host.state.me.id] === 3000);
    assert.equal((await host.emit('addBot')).ok, true);
    assert.equal((await host.emit('addBot')).ok, true);
    await host.waitFor(s => s.room?.players.length === 3);

    await legacy.waitFor(s => Array.isArray(s.rooms));
    assert.equal(legacy.state.rooms.some(r => r.type === 'jinhua'), false);

    assert.equal((await host.emit('start')).ok, true);
    await host.waitFor(s => s.game?.type === 'jinhua');
    let guard = 0;
    while (!host.state.game.done) {
      assert.ok(++guard < 200);
      const g = host.state.game;
      if (g.phase === 'play' && g.turn === host.state.me.id) {
        if (g.options.canPeek) await host.emit('action', { type: 'peek', seq: g.seq });
        else await host.emit('action', { type: 'call', seq: g.seq });
      }
      await host.waitFor(s => s.game?.done || s.game?.seq !== g.seq, 6000);
    }
    assert.equal(host.state.game.done, true);
    assert.equal(Object.values(host.state.room.ledger.stacks).reduce((a, b) => a + b, 0), 9000);
  } finally {
    host?.close();
    legacy?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
