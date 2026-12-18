import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGame, act, canAct, timeout, leave, view, seatLimit } from '../server/games.js';
import { bullValue } from '../server/bull.js';
import { rankJinhua, compareJinhua } from '../server/jinhua.js';
import { chooseBotAction } from '../server/bots.js';

// ============================================================
// BULL 6 (牛头王 · 6 取 5) TESTS
// ============================================================

test('牛头王 104 张原版牛头分值精确，支持 2～8 人、隐私隔离与同步暗选', () => {
  assert.equal(seatLimit('bull'), 8);
  assert.equal(bullValue(55), 7);
  assert.equal(bullValue(11), 5);
  assert.equal(bullValue(99), 5);
  assert.equal(bullValue(10), 3);
  assert.equal(bullValue(100), 3);
  assert.equal(bullValue(5), 2);
  assert.equal(bullValue(95), 2);
  assert.equal(bullValue(1), 1);
  assert.equal(bullValue(104), 1);
  let totalBulls = 0;
  for (let n = 1; n <= 104; n++) totalBulls += bullValue(n);
  assert.equal(totalBulls, 171);

  const g = createGame('bull', ['a', 'b', 'c'], 'a', undefined, { target: 66 });
  assert.equal(g.phase, 'pick');
  assert.equal(g.rows.length, 4);
  assert.equal(g.pendingPicks.length, 3);
  assert.equal(canAct(g, 'a'), true);
  assert.equal(canAct(g, 'b'), true);

  // Player A locks a secret pick; Player B must NOT see A's card
  const aCard = view(g, 'a').hand[0];
  act(g, 'a', { type: 'pick', card: aCard.id });
  assert.equal(canAct(g, 'a'), false);
  assert.equal(view(g, 'a').myPick.id, aCard.id);
  const vb = view(g, 'b');
  assert.equal(vb.myPick, null);
  assert.equal(vb.players.find(p => p.id === 'a').picked, true);
  assert.ok(!JSON.stringify(vb).includes('"' + aCard.id + '"'));
});

test('牛头王精确按从小到大落列、第 6 张吞整列、小于全部列尾触发选列吃牌', () => {
  const g = createGame('bull', ['a', 'b'], 'a', undefined, { target: 66 });
  const c = n => ({ id: 'c-' + n, num: n, bulls: bullValue(n) });
  // Set up 4 rows: Row 0 has 5 cards ending at 50; others start high
  g.rows = [
    [c(10), c(20), c(30), c(40), c(50)], // sum = 3+3+3+3+3 = 15 bulls!
    [c(60)],
    [c(70)],
    [c(80)],
  ];
  g.players[0].hand = [c(5), c(91)];  // a plays 5 (< all 4 rows -> choose!)
  g.players[1].hand = [c(55), c(92)]; // b plays 55 (goes to row 0 -> 6th card eats 15 bulls!)

  act(g, 'a', { type: 'pick', card: 'c-5' });
  act(g, 'b', { type: 'pick', card: 'c-55' });

  // 5 < 55 resolves first -> a must choose a row!
  assert.equal(g.phase, 'choose');
  assert.equal(g.turn, 'a');
  assert.equal(g.chooser.card.num, 5);
  // a chooses Row 1 (card 60, only 3 bulls)
  act(g, 'a', { type: 'chooseRow', row: 1, seq: g.seq });
  assert.equal(g.phase, 'eat');
  assert.equal(g.eat.uid, 'a');
  assert.equal(g.eat.bulls, 3);
  assert.equal(g.players[0].score, 3);
  assert.deepEqual(g.rows[1].map(x => x.num), [5]);

  // Advance resolution -> now b's 55 lands on Row 0 (ends at 50, has 5 cards -> 6th card BOOM!)
  timeout(g);
  assert.equal(g.phase, 'eat');
  assert.equal(g.eat.uid, 'b');
  assert.equal(g.eat.kind, 'sixth');
  assert.equal(g.eat.bulls, 15);
  assert.equal(g.players[1].score, 15);
  assert.deepEqual(g.rows[0].map(x => x.num), [55]);

  // Advance -> next pick phase
  timeout(g);
  assert.equal(g.phase, 'pick');
  assert.equal(g.pendingPicks.length, 2);
});

test('牛头王随机人机（2～8人，33/66/99分）全程合法且最低分胜出', () => {
  for (const target of [33, 66, 99]) {
    for (let n = 2; n <= 8; n++) {
      const ids = [...'abcdefgh'].slice(0, n);
      const g = createGame('bull', ids, ids[0], undefined, { target });
      let steps = 0;
      while (!g.done) {
        assert.ok(++steps < 4000, `bull (${n}p, ${target}) exceeded step budget`);
        if (g.phase === 'resolve' || g.phase === 'eat') {
          timeout(g);
          continue;
        }
        const actor = g.phase === 'pick' ? g.pendingPicks[0] : g.turn;
        const action = chooseBotAction(g, actor);
        assert.ok(action);
        act(g, actor, action);
      }
      assert.equal(g.phase, 'finished');
      const minScore = Math.min(...g.players.map(p => p.score));
      assert.ok(g.players.some(p => p.score >= target));
      assert.deepEqual(
        new Set(g.winners),
        new Set(g.players.filter(p => p.score === minScore).map(p => p.id))
      );
    }
  }
});

// ============================================================
// JINHUA (炸金花 · GOLDEN 3) TESTS
// ============================================================

test('炸金花牌型大小顺序精确：豹子 > 同花顺 > 金花 > 顺子 > 对子 > 散牌，且 235 绝杀豹子', () => {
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
  // 235 kills Trips in 1v1 compare, but loses to Pair/Flush/High
  assert.ok(compareJinhua(h235, tripsA) > 0);
  assert.ok(compareJinhua(tripsA, h235) < 0);
  assert.ok(compareJinhua(h235, pair) < 0);
  assert.ok(compareJinhua(h235, high) < 0);
});

test('炸金花闷牌/看牌双倍成本、手牌隐私、第 2 轮比牌（平手发起方输）与孤注一掷边池清算', () => {
  const g = createGame('jinhua', ['a', 'b', 'c'], 'a', { a: 1000, b: 1000, c: 1000 });
  assert.equal(g.pot, 30);
  assert.equal(g.turn, 'b'); // clockwise after dealer a

  // Blind player cannot see own cards until peeking
  assert.deepEqual(view(g, 'b').players.find(p => p.id === 'b').cards, []);
  assert.equal(view(g, 'b').options.callCost, 10);
  assert.equal(view(g, 'b').options.canCompare, false); // Round 1 blocks compare

  // b peeks (free, still b's turn, call cost doubles to 20!)
  act(g, 'b', { type: 'peek', seq: g.seq });
  assert.equal(g.turn, 'b');
  assert.equal(view(g, 'b').players.find(p => p.id === 'b').cards.length, 3);
  assert.equal(view(g, 'b').options.callCost, 20);
  // Others still cannot see b's cards
  assert.deepEqual(view(g, 'a').players.find(p => p.id === 'b').cards, []);

  // Round 1 bets: b calls (20), c blind-calls (10), a blind-calls (10) -> enters Round 2!
  act(g, 'b', { type: 'call', seq: g.seq });
  act(g, 'c', { type: 'call', seq: g.seq });
  act(g, 'a', { type: 'call', seq: g.seq });
  assert.equal(g.round, 2);
  assert.equal(g.pot, 70);

  // Set equal hands for b and c -> b challenges c -> tie means challenger b loses!
  g.players.find(p => p.id === 'b').cards = ['Ks', 'Kh', '5d'];
  g.players.find(p => p.id === 'c').cards = ['Kd', 'Kc', '5c'];
  act(g, 'b', { type: 'compare', target: 'c', seq: g.seq });
  assert.equal(g.phase, 'pk');
  assert.equal(g.pk.winner, 'c');
  assert.equal(g.pk.loser, 'b');
  // Uninvolved player a must NOT see mid-hand PK cards, while b & c DO
  assert.deepEqual(view(g, 'a').pk.fromCards, []);
  assert.equal(view(g, 'b').pk.fromCards.length, 3);
  assert.equal(view(g, 'c').pk.targetCards.length, 3);

  // Resolve PK -> 2 players left (c and a), all-in enabled!
  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.turn, 'c');
  assert.equal(view(g, 'c').options.canAllIn, true);

  // c goes ALL IN -> a faces all-in -> a calls -> immediate showdown & chip conservation!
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

// ============================================================
// LIVE SOCKET.IO INTEGRATION FOR BULL 6 & JINHUA
// ============================================================

async function connectClient(base, name, auth = { stacking: true, bluff: 1, blast: 1, bull: 1, jinhua: 1 }) {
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

test('牛头王与炸金花完整联机流程：配置切换、旧端隔离、账本筹码与人机完赛', async () => {
  const { createApp } = await import('../server/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'club6-test-'));
  const app = createApp({
    dbPath: join(dir, 'club.sqlite'),
    turnMs: 3000,
    revealMs: 30,
    pulseMs: 20,
    botDelayMs: 8,
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  let hBull, hJh, legacy;
  try {
    hBull = await connectClient(base, 'BullHost');
    hJh = await connectClient(base, 'JinhuaHost');
    legacy = await connectClient(base, 'OldClient', { stacking: true, bluff: 1, blast: 1 });

    // Legacy client cannot create bull or jinhua rooms
    assert.equal((await legacy.emit('create', { type: 'bull', name: 'old' })).ok, false);
    assert.equal((await legacy.emit('create', { type: 'jinhua', name: 'old' })).ok, false);

    // 1) Bull 6 room with target=33 + 2 bots -> play to completion
    assert.equal((await hBull.emit('create', { type: 'bull', name: '牛头测试桌', bullTarget: 66 })).ok, true);
    await hBull.waitFor(s => s.room?.type === 'bull' && s.room.config?.target === 66);
    assert.equal((await hBull.emit('setConfig', { target: 33 })).ok, true);
    await hBull.waitFor(s => s.room?.config?.target === 33);
    assert.equal((await hBull.emit('addBot')).ok, true);
    assert.equal((await hBull.emit('addBot')).ok, true);
    await hBull.waitFor(s => s.room?.players.length === 3);

    // 2) Jinhua room with 3000 chips + 2 bots
    assert.equal((await hJh.emit('create', { type: 'jinhua', name: '金花测试桌', pokerStack: 2000 })).ok, true);
    await hJh.waitFor(s => s.room?.type === 'jinhua' && s.room.ledger?.stacks[hJh.state.me.id] === 2000);
    assert.equal((await hJh.emit('setConfig', { stack: 3000 })).ok, true);
    await hJh.waitFor(s => s.room?.ledger?.stacks[hJh.state.me.id] === 3000);
    assert.equal((await hJh.emit('addBot')).ok, true);
    assert.equal((await hJh.emit('addBot')).ok, true);
    await hJh.waitFor(s => s.room?.players.length === 3);

    // Legacy client must see neither room
    await legacy.waitFor(s => Array.isArray(s.rooms));
    assert.equal(legacy.state.rooms.some(r => r.type === 'bull' || r.type === 'jinhua'), false);

    // Start & finish a Jinhua hand
    assert.equal((await hJh.emit('start')).ok, true);
    await hJh.waitFor(s => s.game?.type === 'jinhua');
    let jGuard = 0;
    while (!hJh.state.game.done) {
      assert.ok(++jGuard < 200);
      const g = hJh.state.game;
      if (g.phase === 'play' && g.turn === hJh.state.me.id) {
        if (g.options.canPeek) await hJh.emit('action', { type: 'peek', seq: g.seq });
        else await hJh.emit('action', { type: 'call', seq: g.seq });
      }
      await hJh.waitFor(s => s.game?.done || s.game?.seq !== g.seq, 6000);
    }
    assert.equal(hJh.state.game.done, true);
    assert.equal(Object.values(hJh.state.room.ledger.stacks).reduce((a, b) => a + b, 0), 9000);

    // Start & finish a Bull 6 game (target 33)
    assert.equal((await hBull.emit('start')).ok, true);
    await hBull.waitFor(s => s.game?.type === 'bull');
    let bGuard = 0;
    while (!hBull.state.game.done) {
      assert.ok(++bGuard < 800);
      const g = hBull.state.game;
      if (g.phase === 'pick' && g.pendingPicks.includes(hBull.state.me.id) && g.hand.length) {
        await hBull.emit('action', { type: 'pick', card: g.hand[0].id });
      } else if (g.phase === 'choose' && g.turn === hBull.state.me.id) {
        await hBull.emit('action', { type: 'chooseRow', row: 0, seq: g.seq });
      }
      await hBull.waitFor(s => s.game?.done || s.game?.seq !== g.seq, 6000);
    }
    assert.equal(hBull.state.game.done, true);
    assert.ok(hBull.state.game.winners.length >= 1);
  } finally {
    hBull?.close();
    hJh?.close();
    legacy?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
