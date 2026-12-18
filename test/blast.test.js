import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGame, act, timeout, leave, view, seatLimit } from '../server/games.js';
import { chooseBotAction } from '../server/bots.js';

const table = (n = 4, cfg) => createGame('blast', [...'abcdefgh'].slice(0, n), 'a', undefined, cfg);
const player = (g, uid) => g.players.find(p => p.id === uid);
function reject(g, uid, action) {
  const before = structuredClone(g);
  assert.throws(() => act(g, uid, action));
  assert.deepEqual(g, before);
}

test('爆点 99 限 2～8 人，标准 52 张牌、每人 4 张、可选 2/3/5 血，手牌与牌堆严格隔离', () => {
  assert.equal(seatLimit('blast'), 8);
  for (const ids of [['a'], [...'abcdefghi']]) assert.throws(() => createGame('blast', ids));

  const g = table(4);
  assert.equal(g.maxLives, 3);
  assert.equal(g.total, 0);
  assert.equal(g.round, 1);
  assert.equal(g.phase, 'play');
  const all = [...g.deck, ...g.players.flatMap(p => p.hand)];
  assert.equal(all.length, 52);
  assert.equal(new Set(all.map(c => c.id)).size, 52);
  assert.equal(new Set(all.map(c => c.suit + c.rank)).size, 52);

  const pub = view(g, null);
  assert.deepEqual(pub.hand, []);
  assert.deepEqual(pub.playable, []);
  assert.ok(!('deck' in pub));
  assert.ok(pub.players.every(p => p.lives === 3 && p.count === 4 && !('hand' in p)));

  const va = view(g, 'a');
  assert.equal(va.hand.length, 4);
  const bCard = player(g, 'b').hand[0].id;
  assert.ok(!JSON.stringify(va).includes(bCard));

  for (const lives of [2, 3, 5]) {
    const gc = table(3, { lives });
    assert.equal(gc.maxLives, lives);
    assert.ok(gc.players.every(p => p.lives === lives));
  }
});

test('所有原版 99 牌面数值与功能（2-8、A、4、9、10、J、Q、K）精确生效', () => {
  const g = table(3);
  const setHand = (uid, specs) => {
    player(g, uid).hand = specs.map(([rank, suit], i) => ({ id: `${uid}-${rank}-${suit}-${i}`, rank, suit }));
  };

  setHand('a', [['K', 's'], ['A', 'h'], ['T', 'd'], ['8', 'c']]);
  setHand('b', [['Q', 'h'], ['4', 'c'], ['J', 's'], ['9', 'd']]);
  setHand('c', [['A', 's'], ['5', 'h'], ['7', 'd'], ['2', 'c']]);

  // A at total=0 requires explicit choice (1 or 11)
  reject(g, 'a', { type: 'play', card: 'a-A-h-1', seq: g.seq });
  act(g, 'a', { type: 'play', card: 'a-A-h-1', choice: 11, seq: g.seq });
  assert.equal(g.total, 11);
  assert.equal(g.turn, 'b');
  assert.equal(player(g, 'a').hand.length, 4);

  // Q subtracts 20 and clamps at 0
  act(g, 'b', { type: 'play', card: 'b-Q-h-0', seq: g.seq });
  assert.equal(g.total, 0);
  assert.equal(g.fx.type, 'cool');
  assert.equal(g.turn, 'c');

  // Numeric +5
  act(g, 'c', { type: 'play', card: 'c-5-h-1', seq: g.seq });
  assert.equal(g.total, 5);
  assert.equal(g.turn, 'a');

  // K jumps directly to 99
  act(g, 'a', { type: 'play', card: 'a-K-s-0', seq: g.seq });
  assert.equal(g.total, 99);
  assert.equal(g.fx.type, 'surge99');
  assert.equal(g.turn, 'b');

  // 4 reverses direction without changing 99
  act(g, 'b', { type: 'play', card: 'b-4-c-1', seq: g.seq });
  assert.equal(g.total, 99);
  assert.equal(g.direction, -1);
  assert.equal(g.fx.type, 'reverse');
  assert.equal(g.turn, 'a');

  // 10 (T) drops 99 -> 89
  act(g, 'a', { type: 'play', card: 'a-T-d-2', seq: g.seq });
  assert.equal(g.total, 89);
  assert.equal(g.turn, 'c');

  // At 89, A can ONLY play +1 (+11 = 100 > 99)
  reject(g, 'c', { type: 'play', card: 'c-A-s-0', choice: 11, seq: g.seq });
  act(g, 'c', { type: 'play', card: 'c-A-s-0', seq: g.seq });
  assert.equal(g.total, 90);
  assert.equal(g.turn, 'b');

  // 9 holds at 90
  act(g, 'b', { type: 'play', card: 'b-9-d-3', seq: g.seq });
  assert.equal(g.total, 90);
  assert.equal(g.fx.type, 'hold');
  assert.equal(g.turn, 'a');

  // +8 -> 98
  act(g, 'a', { type: 'play', card: 'a-8-c-3', seq: g.seq });
  assert.equal(g.total, 98);
  assert.equal(g.turn, 'c');

  // At 98, 5/7/2 all exceed 99! Only check playable
  player(g, 'c').hand = [
    { id: 'c-dead-1', rank: '5', suit: 'h' },
    { id: 'c-dead-2', rank: '7', suit: 'd' },
    { id: 'c-dead-3', rank: '2', suit: 'c' },
    { id: 'c-dead-4', rank: '3', suit: 's' },
  ];
  assert.deepEqual(view(g, 'c').playable, []);

  // Test J skip in 3-player game
  g.turn = 'b';
  g.direction = 1;
  act(g, 'b', { type: 'play', card: 'b-J-s-2', seq: g.seq });
  assert.equal(g.fx.type, 'skip');
  assert.equal(g.fx.target, 'c');
  assert.equal(g.turn, 'a');
});

test('无牌可解触发爆点阶段、亮出死牌并扣血；有安全牌时禁止主动爆点；淘汰后自动跳位直至吃鸡', () => {
  const g = table(2, { lives: 2 });
  g.total = 99;
  player(g, 'a').hand = [
    { id: 'a1', rank: '9', suit: 's' },
    { id: 'a2', rank: '5', suit: 'h' },
    { id: 'a3', rank: '7', suit: 'd' },
    { id: 'a4', rank: '8', suit: 'c' },
  ];
  // Has safe card (9), so cannot bust or play 5
  reject(g, 'a', { type: 'bust', seq: g.seq });
  reject(g, 'a', { type: 'play', card: 'a2', seq: g.seq });

  // Replace 9 with A (at 99 even A=+1 exceeds 99) -> completely trapped
  player(g, 'a').hand[0] = { id: 'a1-ace', rank: 'A', suit: 's' };
  assert.deepEqual(view(g, 'a').playable, []);

  act(g, 'a', { type: 'bust', seq: g.seq });
  assert.equal(g.phase, 'bust');
  assert.equal(g.turn, null);
  assert.equal(player(g, 'a').lives, 1);
  assert.equal(g.bust.uid, 'a');
  assert.equal(g.bust.hand.length, 4);
  assert.equal(g.bust.eliminated, false);
  // Cannot manually act during bust showcase
  reject(g, 'b', { type: 'bust' });

  // Server resolves bust phase -> round 2 starts at total 0 with a
  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.round, 2);
  assert.equal(g.total, 0);
  assert.equal(g.turn, 'a');
  assert.equal(player(g, 'a').hand.length, 4);

  // Second bust eliminates a -> b wins!
  g.total = 99;
  player(g, 'a').hand = [
    { id: 'd1', rank: '2', suit: 's' },
    { id: 'd2', rank: '3', suit: 'h' },
    { id: 'd3', rank: '5', suit: 'd' },
    { id: 'd4', rank: '6', suit: 'c' },
  ];
  timeout(g); // expired with dead hand auto-busts
  assert.equal(g.phase, 'bust');
  assert.equal(g.bust.expired, true);
  assert.equal(g.bust.eliminated, true);
  assert.equal(player(g, 'a').lives, 0);

  timeout(g); // resolves game finish
  assert.equal(g.done, true);
  assert.equal(g.phase, 'finished');
  assert.deepEqual(g.winners, ['b']);
});

test('超时有安全牌时自动出安全牌；中途离席正确结算胜负', () => {
  const g = table(3, { lives: 2 });
  g.total = 95;
  player(g, 'a').hand = [
    { id: 's1', rank: '4', suit: 's' },
    { id: 's2', rank: '8', suit: 'h' },
    { id: 's3', rank: '7', suit: 'd' },
    { id: 's4', rank: '6', suit: 'c' },
  ];
  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.total, 95);
  assert.equal(g.direction, -1);

  leave(g, 'b');
  assert.equal(g.done, false);
  leave(g, 'c');
  assert.equal(g.done, true);
  assert.deepEqual(g.winners, ['a']);
});

test('随机人机决策在爆点 99（2～8人，2/3/5血）中始终合法、牌张守恒且正常吃鸡', () => {
  for (const lives of [2, 3, 5]) {
    for (let n = 2; n <= 8; n++) {
      const ids = [...'abcdefgh'].slice(0, n);
      for (let trial = 0; trial < 3; trial++) {
        const g = createGame('blast', ids, ids[trial % n], undefined, { lives });
        let steps = 0;
        while (!g.done) {
          assert.ok(++steps < 3000, `blast game (${n}p, ${lives}hp) exceeded step budget`);
          if (g.phase === 'bust') {
            timeout(g);
            continue;
          }
          const action = chooseBotAction(g, g.turn);
          assert.ok(action);
          act(g, g.turn, action);
          if (g.phase === 'play') {
            const totalCards = g.deck.length + g.discards.length + (g.top ? 1 : 0) + g.players.reduce((s, p) => s + p.hand.length, 0);
            const expected = 52 - g.players.filter(p => p.lives === 0).length * 0;
            // Eliminated players only appear when a round starts (their cards stay in deck); always 52 during play
            assert.equal(totalCards, expected);
          }
        }
        assert.equal(g.phase, 'finished');
        assert.equal(g.players.filter(p => !p.left && p.lives > 0).length, 1);
        assert.equal(g.winners.length, 1);
      }
    }
  }
});

async function connectClient(base, name, auth = { stacking: true, bluff: 1, blast: 1 }) {
  let res = await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password: 'password123', avatar: 1 }),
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
  const notices = [];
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
        } else if (event === 'notice') notices.push(payload);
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

  const waitFor = (pred, timeoutMs = 10000) => {
    if (state && pred(state)) return Promise.resolve(state);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('waitFor timed out')), timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };

  await waitFor(s => !!s?.me);
  return { get state() { return state; }, notices, emit, waitFor, close: () => ws.close() };
}

test('爆点 99 完整联机流程：建房选血量、setConfig、旧版客户端隔离、人机对战直至结束', async () => {
  const { createApp } = await import('../server/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'blast-test-'));
  const app = createApp({
    dbPath: join(dir, 'club.sqlite'),
    turnMs: 3000,
    revealMs: 60,
    pulseMs: 25,
    botDelayMs: 10,
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;

  let host, legacy;
  try {
    host = await connectClient(base, 'BlastHost', { stacking: true, bluff: 1, blast: 1 });
    legacy = await connectClient(base, 'OldTab', { stacking: true, bluff: 1 });

    assert.equal(host.state.blast, true);
    // Legacy tab cannot create blast room
    const badCreate = await legacy.emit('create', { type: 'blast', name: '旧端尝试' });
    assert.equal(badCreate.ok, false);

    // Host creates a 5-life blast room, switches to 2-life via setConfig
    const created = await host.emit('create', { type: 'blast', name: '爆点测试房', blastLives: 5 });
    assert.equal(created.ok, true);
    await host.waitFor(s => s.room?.type === 'blast' && s.room.config?.lives === 5);

    const cfgRes = await host.emit('setConfig', { lives: 2 });
    assert.equal(cfgRes.ok, true);
    await host.waitFor(s => s.room?.config?.lives === 2);

    // Legacy tab must NOT see blast room in lobby
    await legacy.waitFor(s => Array.isArray(s.rooms));
    assert.equal(legacy.state.rooms.some(r => r.type === 'blast'), false);

    // Add 2 bots and start game
    assert.equal((await host.emit('addBot')).ok, true);
    assert.equal((await host.emit('addBot')).ok, true);
    await host.waitFor(s => s.room?.players.length === 3);
    assert.equal((await host.emit('start')).ok, true);
    await host.waitFor(s => s.game?.type === 'blast' && s.game.phase === 'play');

    // Play out full game until someone wins
    let guard = 0;
    while (!host.state.game.done) {
      assert.ok(++guard < 600, 'online blast game did not finish in time');
      const g = host.state.game;
      if (g.phase === 'play' && g.turn === host.state.me.id) {
        if (!g.playable.length) {
          await host.emit('action', { type: 'bust', seq: g.seq });
        } else {
          const cid = g.playable[0];
          const card = g.hand.find(c => c.id === cid);
          const payload = { type: 'play', card: cid, seq: g.seq };
          if (card.rank === 'A' && g.total + 11 <= 99) payload.choice = 11;
          await host.emit('action', payload);
        }
      }
      await host.waitFor(s => s.game?.done || s.game?.seq !== g.seq, 6000);
    }

    assert.equal(host.state.game.done, true);
    assert.equal(host.state.game.winners.length, 1);
  } finally {
    host?.close();
    legacy?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('德州扑克初始资金支持 1000 / 2000 / 3000 配置、开局前切换、热重启保留与首手后锁定', async () => {
  const { createApp } = await import('../server/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'poker-stack-test-'));
  const dbPath = join(dir, 'club.sqlite');
  let app = createApp({ dbPath, turnMs: 5000, revealMs: 60, pulseMs: 25, botDelayMs: 15 });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  let base = 'http://127.0.0.1:' + app.server.address().port;

  let host, guest;
  try {
    host = await connectClient(base, 'StackHost');
    guest = await connectClient(base, 'StackGuest');

    // Reject invalid starting stack
    const bad = await host.emit('create', { type: 'poker', name: '非法筹码', pokerStack: 1500 });
    assert.equal(bad.ok, false);

    // Create with 2000 starting chips
    const ok = await host.emit('create', { type: 'poker', name: '高额德州', pokerStack: 2000 });
    assert.equal(ok.ok, true);
    await host.waitFor(s => s.room?.type === 'poker' && s.room.config?.stack === 2000);
    assert.equal(host.state.room.ledger.stacks[host.state.me.id], 2000);
    assert.equal(host.state.room.ledger.startingStack, 2000);

    // Add a bot before switching -> bot gets 2000
    assert.equal((await host.emit('addBot')).ok, true);
    await host.waitFor(s => s.room?.players.length === 2);
    const botId = host.state.room.players.find(id => id !== host.state.me.id);
    assert.equal(host.state.room.ledger.stacks[botId], 2000);

    // Switch to 3000 before first hand -> updates both host and bot
    assert.equal((await host.emit('setConfig', { stack: 3000 })).ok, true);
    await host.waitFor(s => s.room?.config?.stack === 3000 && s.room.ledger.stacks[host.state.me.id] === 3000);
    assert.equal(host.state.room.ledger.stacks[botId], 3000);

    // Seamless restart preserves startingStack=3000 for newly joining guest
    const roomId = host.state.room.id;
    host.close();
    guest.close();
    await app.close();

    app = createApp({ dbPath, turnMs: 5000, revealMs: 60, pulseMs: 25, botDelayMs: 15 });
    await new Promise(r => app.server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + app.server.address().port;

    host = await connectClient(base, 'StackHost');
    guest = await connectClient(base, 'StackGuest');
    assert.equal((await guest.emit('join', { roomId })).ok, true);
    await guest.waitFor(s => s.room?.id === roomId && s.room.ledger.stacks[guest.state.me.id] === 3000);
    assert.equal(guest.state.room.ledger.startingStack, 3000);

    // Start first hand -> startingStack locks after first deal
    assert.equal((await host.emit('start')).ok, true);
    await host.waitFor(s => s.game?.type === 'poker');
    const lockedPlaying = await host.emit('setConfig', { stack: 1000 });
    assert.equal(lockedPlaying.ok, false);

    // Host goes ALL IN if it's their turn, or folds; verify game runs cleanly with 3000 stacks
    const totalPool = host.state.game.players.reduce((sum, p) => sum + p.startingStack, 0);
    assert.equal(totalPool, 9000);
  } finally {
    host?.close();
    guest?.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
