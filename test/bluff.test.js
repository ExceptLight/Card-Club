import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, act, timeout, leave, view, seatLimit } from '../server/games.js';

const table = (n = 4) => createGame('bluff', [...'abcd'].slice(0, n), 'a');
const player = (g, uid) => g.players.find(p => p.id === uid);
const move = (g, n = 1) => {
  const cards = view(g, g.turn).hand.slice(0, n).map(c => c.id);
  act(g, g.turn, { type: 'play', cards, seq: g.seq });
};
const challenge = g => act(g, g.turn, { type: 'challenge', seq: g.seq });
function reject(g, uid, action) {
  const before = structuredClone(g);
  assert.throws(() => act(g, uid, action));
  assert.deepEqual(g, before);
}

test('夜猫酒馆限 2～4 人，三盏灯、每人五张牌，观众和牌友无权看他人手牌', () => {
  assert.equal(seatLimit('bluff'), 4);
  assert.equal(seatLimit('poker'), 8);
  assert.equal(seatLimit('shift'), 8);
  for (const ids of [['a'], [...'abcde']]) assert.throws(() => createGame('bluff', ids));
  const g = table();
  const cards = g.players.flatMap(p => p.hand);
  assert.equal(new Set(cards.map(c => c.id)).size, 20);
  for (const mark of ['moon','star','flame','paw']) {
    assert.ok(cards.filter(c => c.mark === mark).length <= (mark === 'paw' ? 3 : 7));
  }
  const v = view(g, null);
  assert.equal(v.phase, 'play');
  assert.equal(v.round, 1);
  assert.ok(['moon','star','flame'].includes(v.mark));
  assert.deepEqual(v.hand, []);
  assert.ok(v.players.every(p => p.lights === 3 && p.count === 5 && !('hand' in p)));
  assert.ok(!('deck' in v));
  assert.equal(view(g, 'a').hand.length, 5);
  const hidden = view(g, 'a').hand[0];
  move(g, 3);
  for (const uid of [null, 'a', 'b', 'c', 'd']) {
    const snapshot = view(g, uid);
    assert.deepEqual(snapshot.claim, { uid: 'a', count: 3 });
    assert.equal(snapshot.reveal, null);
    assert.ok(!JSON.stringify(snapshot).includes(hidden.id));
  }
});

test('拒绝重复牌、越权、过期请求、客户端伪造超时和首家质疑，失败不改变牌局', () => {
  const g = table(2);
  const cards = view(g, 'a').hand.map(c => c.id);
  const foreign = view(g, 'b').hand[0].id;
  for (const ids of [[], [null], [cards[0], cards[0]], [foreign], cards, '1', null]) {
    reject(g, 'a', { type: 'play', cards: ids });
  }
  reject(g, 'b', { type: 'play', cards:[foreign] });
  reject(g, 'a', { type: 'timeout' });
  reject(g, 'a', { type: 'challenge' });
  move(g);
  move(g);
  reject(g, 'a', { type: 'challenge', seq: 0 });
  reject(g, 'a', { type: 'play', cards:[cards[0]] });
  challenge(g);
  reject(g, null, { type:'timeout' });
  reject(g, 'a', { type:'challenge' });
  timeout(g);
  reject(g, g.turn, { type:'play', cards:[cards[1]] });
});

test('质疑只翻上家最后一批，猫爪万能，真假混出时失灯，亮牌期间可恢复且胜方先手', () => {
  const g = table();
  g.mark = 'moon';
  player(g,'a').hand[0].mark = 'flame';
  player(g,'b').hand[0].mark = 'moon';
  player(g,'b').hand[1].mark = 'paw';
  move(g);
  move(g, 2);
  const restored = JSON.parse(JSON.stringify(g));
  challenge(restored);
  const v = view(restored, null);
  assert.equal(v.turn, null);
  assert.equal(v.done, false);
  assert.equal(v.phase, 'reveal');
  assert.equal(v.claim, null);
  assert.equal(v.reveal.lie, false);
  assert.equal(v.reveal.uid, 'b');
  assert.equal(v.reveal.challenger, 'c');
  assert.equal(v.reveal.winner, 'b');
  assert.equal(v.reveal.loser, 'c');
  assert.deepEqual(v.reveal.cards.map(c => c.mark), ['moon','paw']);
  v.reveal.cards[0].mark = 'star';
  assert.equal(restored.reveal.cards[0].mark, 'moon');
  const resumed = JSON.parse(JSON.stringify(restored));
  timeout(resumed);
  assert.equal(resumed.turn, 'b');
  assert.equal(resumed.round, 2);
  assert.equal(resumed.reveal, null);
  assert.equal(player(resumed, 'c').lights, 2);
  resumed.mark = 'flame';
  const hand = player(resumed, 'b').hand;
  [hand[0].mark, hand[1].mark, hand[2].mark] = ['flame','star','paw'];
  move(resumed,3);
  challenge(resumed);
  assert.equal(resumed.reveal.lie, true);
  assert.equal(resumed.reveal.loser, 'b');
  timeout(resumed);
  assert.equal(resumed.turn, 'c');
  assert.equal(player(resumed, 'b').lights, 2);
});

test('空手保留最后一批的质疑窗口，之后跳过，最后持牌者只能质疑', () => {
  const g = table(3);
  for (const n of [3,3,1,2]) move(g,n);
  assert.equal(g.turn, 'b');
  assert.equal(view(g,'b').mustChallenge, false);
  assert.deepEqual(view(g,'b').claim, { uid:'a', count:2 });
  move(g);
  move(g);
  assert.equal(g.turn, 'b');
  move(g);
  const v = view(g,'c');
  assert.equal(g.turn, 'c');
  assert.equal(v.mustChallenge, true);
  assert.deepEqual(v.claim, { uid:'b', count:1 });
  reject(g, 'c', {type:'play', cards:[v.hand[0].id]});
  challenge(g);
  assert.equal(g.reveal.uid, 'b');
});

test('超时首家优先出真牌，有上家时自动质疑，熄灯后不再发牌，最后一人获胜', () => {
  const g = table(3);
  g.mark = 'star';
  const hand = player(g,'a').hand;
  hand[0].mark = 'flame';
  hand[1].mark = 'paw';
  player(g,'b').lights = 1;
  timeout(g);
  timeout(g);
  assert.equal(g.reveal.cards[0].mark, 'paw');
  assert.equal(player(g,'b').lights, 0);
  assert.deepEqual(view(g, 'b').hand, []);
  timeout(g);
  assert.equal(g.turn, 'a');
  assert.deepEqual(view(g, 'b').hand, []);
  assert.equal(view(g, 'a').hand.length, 5);
  player(g,'c').lights = 1;
  player(g,'a').hand[0].mark = g.mark;
  move(g);
  assert.equal(g.turn, 'c');
  timeout(g);
  assert.equal(g.done, false);
  timeout(g);
  assert.equal(g.done, true);
  assert.equal(g.phase, 'finished');
  assert.deepEqual(g.winners, ['a']);
  assert.equal(view(g,'a').hand.length, 0);
});

test('上家离席撤销暗牌，最后持牌者无法质疑自己或离席者时重新发牌', () => {
  const g = table();
  move(g);
  leave(g,'a');
  assert.equal(g.claim, null);
  assert.equal(g.turn, 'b');
  reject(g,'b',{ type:'challenge' });
  assert.deepEqual(view(g,'a').hand, []);
  for (const n of [3,3,1,2,2]) move(g,n);
  assert.equal(view(g,'d').mustChallenge, true);
  leave(g, 'c');
  assert.equal(g.round, 2);
  assert.equal(g.turn, 'd');
  assert.equal(view(g,'d').mustChallenge, false);
  assert.equal(view(g,'b').hand.length, 5);
  leave(g, 'b');
  assert.deepEqual(g.winners, ['d']);

  const self = table(3);
  for (const n of [3,1,1,2,1]) move(self,n);
  leave(self,'c');
  assert.equal(self.round, 2);
  assert.equal(self.claim, null);
});

test('亮牌中胜方离席顺延先手，唯一亮灯者离席时不会将胜利判给已离席的人', () => {
  const g = table(3);
  player(g,'a').hand[0].mark = g.mark;
  move(g);
  challenge(g);
  leave(g, 'a');
  timeout(g);
  assert.equal(g.turn, 'b');
  assert.equal(player(g, 'a').hand.length, 0);
  player(g, 'b').hand[0].mark = g.mark;
  player(g, 'c').lights = 1;
  move(g);
  challenge(g);
  leave(g, 'b');
  timeout(g);
  assert.equal(g.done, true);
  assert.deepEqual(g.winners, []);
});

test('2～4 人全程超时能够自行结算，行动中只有持牌者可以接牌', () => {
  for (const n of [2,3,4]) {
    const g = table(n);
    while (!g.done) {
      assert.ok(g.seq < 3 * 3 * n);
      if (g.phase === 'play') assert.ok(view(g,g.turn).hand.length);
      timeout(g);
    }
    assert.equal(g.players.filter(p => p.lights > 0).length, 1);
    assert.equal(g.winners.length, 1);
  }
});

test('固定生命支持 2 / 3 / 5 血配置，非法血量回退默认 3 血', () => {
  for (const lives of [2, 3, 5]) {
    const g = createGame('bluff', ['a', 'b', 'c'], 'a', undefined, { mode: 'fixed', lives });
    const v = view(g, 'a');
    assert.equal(v.mode, 'fixed');
    assert.equal(v.maxLights, lives);
    assert.ok(v.players.every(p => p.lights === lives));
  }
  const fallback = createGame('bluff', ['a', 'b'], 'a', undefined, { mode: 'fixed', lives: 99 });
  assert.equal(view(fallback, 'a').maxLights, 3);
});

test('左轮轮盘：6 弹仓 1 实弹，不泄露子弹位置，支持手动扣扳机与超时自动开枪', () => {
  const g = createGame('bluff', ['a', 'b', 'c'], 'a', undefined, { mode: 'roulette' });
  const v0 = view(g, 'a');
  assert.equal(v0.mode, 'roulette');
  assert.equal(v0.chambers, 6);
  assert.ok(v0.players.every(p => p.lights === 1 && p.chambers === 6 && p.fired === 0 && !('bulletSlot' in p)));
  assert.ok(!JSON.stringify(v0).includes('bulletSlot'));

  // Force player 'a' to lie and have bullet in slot 1 (2nd pull is lethal, 1st pull is blank)
  g.mark = 'moon';
  player(g, 'a').hand[0].mark = 'flame';
  player(g, 'a').bulletSlot = 1;
  move(g);
  challenge(g);

  // During reveal in roulette mode, loser is NOT dead yet
  assert.equal(g.phase, 'reveal');
  assert.equal(player(g, 'a').lights, 1);
  assert.equal(player(g, 'a').chambers, 6);

  // Clock advances reveal -> trigger (loser's turn to pull)
  timeout(g);
  assert.equal(g.phase, 'trigger');
  assert.equal(g.turn, 'a');
  assert.deepEqual(view(g, 'a').trigger, { uid: 'a', winner: 'b', chambers: 6, fired: 0, total: 6 });
  // Cannot play cards or challenge during trigger, and others cannot pull
  reject(g, 'b', { type: 'pull', seq: g.seq });
  reject(g, 'a', { type: 'challenge', seq: g.seq });
  reject(g, 'a', { type: 'play', cards: [player(g, 'a').hand[0].id], seq: g.seq });

  // 1st pull: manual pull -> blank click!
  act(g, 'a', { type: 'pull', seq: g.seq });
  assert.equal(g.phase, 'shot');
  assert.equal(g.turn, null);
  assert.equal(g.shot.hit, false);
  assert.equal(g.shot.expired, false);
  assert.equal(g.shot.chambersBefore, 6);
  assert.equal(g.shot.chambersAfter, 5);
  assert.equal(player(g, 'a').lights, 1);
  assert.equal(player(g, 'a').chambers, 5);

  // Clock advances shot -> next round led by challenge winner 'b'
  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.round, 2);
  assert.equal(g.turn, 'b');

  // Make 'a' lose again (b tells truth, c passes? Actually make b play true card and force c->a)
  // Simpler: set b's card true, a challenges b -> a loses -> timeout auto-pulls slot 1 -> BANG!
  g.mark = 'star';
  player(g, 'b').hand[0].mark = 'star';
  player(g, 'c').hand[0].mark = 'star';
  move(g); // b plays
  move(g); // c plays true star
  challenge(g); // a challenges c and fails!
  assert.equal(g.reveal.loser, 'a');
  timeout(g); // reveal -> trigger (a)
  assert.equal(g.phase, 'trigger');
  assert.equal(g.turn, 'a');
  assert.equal(g.trigger.chambers, 5);

  // Timeout automatically pulls trigger -> slot 1 is lethal -> BANG!
  timeout(g);
  assert.equal(g.phase, 'shot');
  assert.equal(g.shot.hit, true);
  assert.equal(g.shot.expired, true);
  assert.equal(player(g, 'a').lights, 0);
  assert.equal(player(g, 'a').chambers, 4);

  // Clock advances shot -> round 3 without 'a'
  timeout(g);
  assert.equal(g.phase, 'play');
  assert.equal(g.round, 3);
  assert.equal(view(g, 'a').hand.length, 0);
});

test('左轮轮盘：2～4 人全程超时均可正常结束，开枪阶段离席正确处理', () => {
  for (const n of [2, 3, 4]) {
    const g = createGame('bluff', [...'abcd'].slice(0, n), 'a', undefined, { mode: 'roulette' });
    let steps = 0;
    while (!g.done) {
      assert.ok(++steps < 250, 'roulette game exceeded step budget');
      timeout(g);
    }
    assert.equal(g.phase, 'finished');
    assert.equal(g.players.filter(p => p.lights > 0).length, 1);
    assert.equal(g.winners.length, 1);
  }

  // Trigger holder leaves in 3-player game -> starts next round cleanly
  const h = createGame('bluff', ['a', 'b', 'c'], 'a', undefined, { mode: 'roulette' });
  h.mark = 'moon';
  player(h, 'a').hand[0].mark = 'flame';
  move(h);
  challenge(h);
  timeout(h); // reveal -> trigger (a)
  assert.equal(h.phase, 'trigger');
  assert.equal(h.turn, 'a');
  leave(h, 'a');
  assert.equal(h.phase, 'play');
  assert.equal(h.round, 2);
  assert.equal(h.turn, 'b');
});
