import test from 'node:test';
import assert from 'node:assert/strict';
import { createGame, act, timeout, leave, view } from '../server/games.js';
import { rankHand } from '../server/poker.js';

const poker = (n = 3) => createGame('poker', [...'abcdefgh'].slice(0, n), 'a');
const withStacks = stacks => createGame('poker', Object.keys(stacks), 'a', stacks);
const shift = () => createGame('shift', ['a', 'b', 'c'], 'a');
const deckSize = 122;
const player = (g, id) => g.players.find(p => p.id === id);
const play = (g, type, amount) => act(g, g.turn, { type, amount });
const options = g => view(g, g.turn).options;
const sum = (g, field) => g.players.reduce((n, p) => n + p[field], 0);

function invalid(g, uid, action) {
  const previous = structuredClone(g);
  assert.throws(() => act(g, uid, action));
  assert.deepEqual(g, previous);
}

function runout(g, cards) {
  const [a, b, c, d, e] = cards.split(' ');
  g.deck = ['4s', a, b, c, '4h', d, '4d', e].reverse();
}

test('座位校验、越权与非法动作均不改变牌局', () => {
  for (const ids of [['a'], ['a', 'a'], [...'abcdefghi'], [null, 'a']])
    assert.throws(() => createGame('poker', ids));
  assert.throws(() => createGame('other', ['a', 'b']));
  const g = poker();
  invalid(g, 'b', { type: 'call' });
  invalid(g, 'd', { type: 'fold' });
  for (const amount of [-1, 39, 1001, NaN, Infinity, 80.5, '100', true])
    invalid(g, 'a', { type: 'raise', amount });
  for (const type of ['check', 'timeout', 'draw', '__proto__', 'allIn', null])
    invalid(g, 'a', { type });
  leave(g, 'c');
  assert.equal(g.turn, 'a');
  leave(g, 'a');
  assert.deepEqual(g.winners, ['b']);
  invalid(g, 'b', { type: 'fold' });
});

test('德州大小盲、翻前加注、各街顺序、手牌隐私及摊牌', () => {
  const g = poker();
  assert.deepEqual([g.sb, g.bb, g.turn, g.pot], ['b', 'c', 'a', 30]);
  const v = view(g, 'a');
  assert.deepEqual(v.players.map(p => p.cards.length), [2, 0, 0]);
  assert.ok(!('deck' in v));
  assert.equal(view(g, 'b').options, null);
  assert.deepEqual(view(g, 'x').players.map(p => p.cards), [[], [], []]);
  v.players[0].cards.pop();
  assert.equal(g.players[0].cards.length, 2);
  play(g, 'raise', 70);
  assert.deepEqual(options(g), { call: 60, minRaise: 120, maxRaise: 1000, canRaise: true });
  play(g, 'fold');
  play(g, 'call');
  assert.equal(g.pot, 150);
  for (const [size, street] of [[3, 'flop'], [4, 'turn'], [5, 'river']]) {
    assert.deepEqual([g.board.length, g.stage, g.turn], [size, street, 'c']);
    assert.equal(options(g).minRaise, 20);
    invalid(g, 'c', { type: 'call' });
    timeout(g);
    assert.equal(g.turn, 'a');
    play(g, 'check');
  }
  assert.equal(sum(g, 'stack'), 3000);
  assert.equal(sum(g, 'win'), 150);
  assert.equal(g.stage, 'showdown');
  assert.equal(g.turn, null);
  const showdownView = view(g, 'x');
  assert.deepEqual(showdownView.players.map(p => p.cards.length), [2, 0, 2]);
  assert.deepEqual(showdownView.players.map(p => p.bestCards.length), [5, 0, 5]);
  assert.ok(showdownView.players[0].handScore > 0 && showdownView.players[0].handCategory >= 0);
  assert.equal(showdownView.players[1].handScore, 0);
  assert.equal(showdownView.players[1].handCategory, -1);
});

test('单挑庄家先下注、翻后大盲先动，超时弃牌不亮底牌', () => {
  const g = poker(2);
  assert.deepEqual([g.sb, g.bb, g.turn], ['a', 'b', 'a']);
  play(g, 'call');
  assert.equal(g.turn, 'b');
  play(g, 'check');
  assert.deepEqual([g.turn, g.stage], ['b', 'flop']);
  play(g, 'raise', 980);
  assert.deepEqual(options(g), { call: 980, minRaise: 980, maxRaise: 980, canRaise: false });
  timeout(g);
  assert.deepEqual(g.winners, ['b']);
  assert.equal(g.pot, 40);
  assert.equal(player(g, 'b').stack, 1020);
  assert.deepEqual(view(g, 'a').players[1].cards, []);
});

test('连续两手按上一手结算后的筹码重新扣盲注，不修改传入账本', () => {
  const first = poker(2);
  play(first, 'fold');
  const stacks = Object.freeze(Object.fromEntries(first.players.map(p => [p.id, p.stack])));
  assert.deepEqual(stacks, { a: 990, b: 1010 });
  const second = createGame('poker', ['a', 'b'], 'b', stacks);
  const v = view(second, 'b');
  assert.deepEqual(v.players.map(p => [p.id, p.startingStack, p.stack, p.bet]),
    [['a', 990, 970, 20], ['b', 1010, 1000, 10]]);
  assert.equal(v.options.maxRaise, 1010);
  play(second, 'fold');
  assert.deepEqual(second.players.map(p => p.stack), [1000, 1000]);
});

test('拒绝缺失、非正整数或不安全的起始筹码', () => {
  for (const value of [0, -1, 3.5, NaN, Infinity, '50', null, true, Number.MAX_SAFE_INTEGER])
    assert.throws(() => withStacks({ a: value, b: 1 }), /筹码/);
  assert.throws(() => createGame('poker', ['a', 'b'], 'a', { a: 1 }), /筹码/);
  assert.throws(() => createGame('poker', ['a', 'b'], 'a', Object.create({ a: 1, b: 5 })), /筹码/);
});

test('单挑盲注不足时只投入剩余筹码，无需跟注则开局即摊牌、退回多余筹码', () => {
  for (const a of [1, 9, 10, 11, 19, 20, 21, 1300]) {
    for (const b of [1, 9, 10, 11, 19, 20, 21, 700]) {
      const g = withStacks({ a, b });
      assert.match(g.log[0].text, new RegExp('^小盲 ' + Math.min(a, 10) + '( 全下)?$'));
      assert.match(g.log[1].text, new RegExp('^大盲 ' + Math.min(b, 20) + '( 全下)?$'));
      assert.equal(g.done, a <= 10 || b <= 10);
      if (!g.done) {
        assert.equal(g.turn, 'a');
        assert.equal(options(g).call, Math.min(a, b, 20) - 10);
        assert.equal(options(g).canRaise, a > 20 && b > 20);
        play(g, 'call');
        while (!g.done) play(g, 'check');
      }
      assert.equal(g.board.length, 5);
      assert.equal(g.turn, null);
      assert.equal(g.pot, Math.min(a, b, 20) * 2);
      assert.equal(sum(g, 'win'), g.pot);
      assert.equal(sum(g, 'stack'), a + b);
      assert.ok(g.players.every(p => p.stack >= 0 && p.total <= p.startingStack));
    }
  }
});

test('单挑短码全下遇超时弃牌，退回未跟注部分', () => {
  const g = withStacks({ a: 700, b: 13 });
  assert.equal(g.bet, 13);
  assert.equal(options(g).call, 3);
  invalid(g, 'a', { type: 'raise', amount: 40 });
  timeout(g);
  assert.equal(g.pot, 20);
  assert.deepEqual(g.players.map(p => p.stack), [690, 23]);
});

test('双盲均不足时仅跟实际大盲，全下后独立分配主池和边池', () => {
  const g = withStacks({ a: 100, b: 7, c: 14 });
  assert.deepEqual(g.players.map(p => p.stack), [100, 0, 0]);
  assert.equal(options(g).call, 14);
  assert.equal(options(g).canRaise, false);
  runout(g, '2h 3d 7s 9d Jc');
  player(g, 'a').cards = ['Qh', 'Qd'];
  player(g, 'b').cards = ['Ah', 'Ad'];
  player(g, 'c').cards = ['Kh', 'Kd'];
  play(g, 'call');
  assert.deepEqual(g.players.map(p => p.win), [0, 21, 14]);
  assert.deepEqual(g.players.map(p => p.stack), [86, 21, 14]);
  assert.equal(g.pot, 35);
});

test('多人短大盲仍需按标准大盲跟注，全下者离席保留主池资格', () => {
  const g = withStacks({ a: 100, b: 500, c: 4 });
  runout(g, '2h 3d 7s 9d Jc');
  player(g, 'a').cards = ['Qh', 'Qd'];
  player(g, 'b').cards = ['Kh', 'Kd'];
  player(g, 'c').cards = ['Ah', 'Ad'];
  leave(g, 'c');
  assert.equal(g.turn, 'a');
  assert.deepEqual(options(g), { call: 20, minRaise: 40, maxRaise: 100, canRaise: true });
  play(g, 'call');
  assert.equal(options(g).call, 10);
  play(g, 'call');
  assert.equal(g.stage, 'flop');
  leave(g, 'a');
  assert.deepEqual(g.players.map(p => p.win), [0, 32, 12]);
  assert.deepEqual(g.players.map(p => p.stack), [80, 512, 12]);
});

test('全下自动发完公共牌，平分时余数从庄家左侧开始分配', () => {
  const g = poker(2);
  runout(g, 'Th Jh Qh Kh Ah');
  player(g, 'a').cards = ['As', 'Ks'];
  player(g, 'b').cards = ['Ac', 'Kc'];
  play(g, 'raise', 1000);
  play(g, 'call');
  assert.equal(g.board.length, 5);
  assert.equal(g.pot, 2000);
  assert.equal(g.players[0].handName, '皇家同花顺');
  assert.deepEqual(g.players.map(p => p.win), [1000, 1000]);

  const odd = poker();
  runout(odd, 'Th Jh Qh Kh Ah');
  odd.players.forEach((p, i) => { p.cards = ['A' + 'scd'[i], 'K' + 'scd'[i]]; });
  play(odd, 'raise', 41);
  play(odd, 'call');
  play(odd, 'call');
  play(odd, 'fold');
  while (!odd.done) play(odd, 'check');
  assert.deepEqual(odd.players.map(p => p.win), [61, 0, 62]);
  assert.equal(sum(odd, 'stack'), 3000);
});

test('不同深度下主池和边池独立结算', () => {
  const g = withStacks({ a: 100, b: 300, c: 1000 });
  runout(g, '2h 3d 7s 9d Jc');
  player(g, 'a').cards = ['Ah', 'Ad'];
  player(g, 'b').cards = ['Kh', 'Kd'];
  player(g, 'c').cards = ['Qh', 'Qd'];
  play(g, 'raise', 100);
  play(g, 'raise', 300);
  assert.equal(options(g).canRaise, false);
  play(g, 'call');
  assert.equal(g.done, true);
  assert.equal(g.pot, 700);
  assert.deepEqual(g.players.map(p => p.win), [300, 400, 0]);
  assert.equal(sum(g, 'stack'), 1400);
});

test('未满额的全下不能单独重开加注，累计满额才可重开', () => {
  const g = withStacks({ a: 1000, b: 120, c: 1000 });
  play(g, 'raise', 100);
  assert.equal(options(g).minRaise, 120);
  play(g, 'raise', 120);
  play(g, 'call');
  assert.equal(options(g).canRaise, false);
  invalid(g, 'a', { type: 'raise', amount: 500 });
  play(g, 'call');
  assert.equal(options(g).canRaise, true);

  const h = withStacks({ a: 140, b: 180, c: 1000, d: 1000 });
  play(h, 'raise', 100); // d
  play(h, 'raise', 140);
  play(h, 'raise', 180);
  play(h, 'call');
  assert.equal(options(h).canRaise, true);
  assert.equal(options(h).minRaise, 260);
});

test('牌型顺序、A2345、踢脚牌、双三条、三对', () => {
  const rank = s => rankHand(s.split(' ')).score;
  const hands = [
    'Ah Kh 8s 6d 2c', 'Ah Kh 8s 6d 6c', 'Ah Kh Ks 6d 6c', 'Ah Kh As 6d Ac',
    'Ah 2h 3s 4d 5c', '6h 2h 3s 4d 5c', 'Ah Kh 8h 6h 2h', 'Ah As Ac 6d 6c',
    'Ah As Ac Ad 6c', 'Ah 2h 3h 4h 5h', 'Th Jh Qh Kh Ah',
  ].map(rank);
  for (let i = 1; i < hands.length; i++) assert.ok(hands[i] > hands[i - 1]);
  assert.ok(rank('Ah As 7c 3s 2d') > rank('Ah As 6c 5s 4d'));
  assert.equal(rank('Ah As Ac Kh Kd Ks 2d'), rank('Ah As Ac Kh Kd'));
  assert.equal(rank('Ah As Qd Kh Kd Qs 2d'), rank('Ah As Qd Kh Kd'));
});

test('变色风暴隐藏对手手牌，校验颜色、卡片归属和棱镜参数', () => {
  const g = shift();
  g.top = { id: 'T', color: 'red', value: '3' };
  g.color = 'red';
  g.players[0].hand = [
    { id: 'X', color: 'blue', value: '5' },
    { id: 'Y', color: 'yellow', value: '3' },
    { id: 'Z', color: 'wild', value: 'prism' },
  ];
  const v = view(g, 'a');
  assert.deepEqual(v.playable, ['Y', 'Z']);
  assert.equal(v.players[1].count, 6);
  assert.ok(!('hand' in v.players[1]));
  assert.deepEqual(view(g, 'x').hand, []);
  assert.deepEqual(view(g, 'b').playable, []);
  invalid(g, 'a', { type: 'play', card: g.players[1].hand[0].id });
  invalid(g, 'a', { type: 'play', card: 'X' });
  invalid(g, 'a', { type: 'play', card: 'Z', color: 'wild' });
  invalid(g, 'a', { type: 'timeout' });
  act(g, 'a', { type: 'play', card: 'Z', color: 'green' });
  assert.equal(g.color, 'green');
  assert.equal(g.turn, 'b');
  timeout(g);
  assert.equal(g.players[1].hand.length, 7);
  assert.deepEqual(view(g, 'a').draws, [{ uid: 'b', count: 1 }]);
  assert.equal(g.turn, 'c');
});

test('回旋改变顺序，脉冲影响所有对手，最后一张获胜', () => {
  const g = shift();
  g.players[0].hand = [{ id: 'W', color: g.color, value: 'swap' }, g.players[0].hand[0]];
  g.players[2].hand = [{ id: 'P', color: g.color, value: 'pulse' }];
  act(g, 'a', { type: 'play', card: 'W' });
  assert.deepEqual([g.turn, g.direction, g.players[2].hand.length], ['c', -1, 2]);
  assert.deepEqual(view(g, 'b').draws, [{ uid: 'c', count: 1 }]);
  act(g, 'c', { type: 'play', card: 'P' });
  assert.deepEqual(g.players.map(p => p.hand.length), [2, 7, 1]);
  assert.deepEqual(view(g, 'b').draws, [{ uid: 'a', count: 1 }, { uid: 'b', count: 1 }]);
  assert.deepEqual(view(g, 'b').fx, { type: 'pulse', by: 'c', targets: ['a', 'b'] });
  assert.equal(g.turn, 'b');
  leave(g, 'b');
  assert.deepEqual(view(g, 'a').draws, []);
  assert.equal(view(g, 'a').fx, null);
  assert.equal(g.turn, 'a');
  leave(g, 'a');
  assert.deepEqual(g.winners, ['c']);

  const h = shift();
  h.players[0].hand = [{ id: 'N', color: h.color, value: '9' }];
  act(h, 'a', { type: 'play', card: 'N' });
  assert.deepEqual(h.winners, ['a']);
  assert.equal(h.turn, null);
});

test('禁止牌跳过当前方向的下家，双人时自己继续，已离席的座位不计入', () => {
  const g = createGame('shift', ['a', 'b', 'c', 'd'], 'a');
  const other = g.color === 'red' ? 'green' : 'red';
  leave(g, 'd');
  g.direction = -1;
  g.players[0].hand.push({ id: 'S', value: 'skip', color: g.color });
  g.players[1].hand.push({ id: 'T', value: 'skip', color: other });
  act(g, 'a', { type: 'play', card: 'S' });
  assert.equal(g.turn, 'b');
  assert.equal(player(g, 'c').last, '被跳过');
  assert.deepEqual(view(g, 'b').fx, { type: 'skip', by: 'a', target: 'c' });
  assert.ok(view(g, 'b').playable.includes('T'));
  leave(g, 'c');
  act(g, 'b', { type: 'play', card: 'T' });
  assert.equal(g.turn, 'b');
  assert.deepEqual(view(g, 'b').fx, { type: 'skip', by: 'b', target: 'a' });
  assert.equal(g.color, other);
  assert.deepEqual(g.draws, []);
});

test('加牌首次须匹配，后续任意颜色 +2、+4 和变色 +4 可相互叠加，罚抽后恢复正常出牌', () => {
  const g = shift();
  g.top = { id: 'top', value: '7', color: 'red' };
  g.color = 'red';
  player(g, 'a').hand = [
    { id: 'A', value: 'draw2', color: 'red' }, { id: 'B', value: 'draw4', color: 'blue' },
    { id: 'C', value: 'wild4', color: 'wild' },
  ];
  player(g, 'b').hand = [
    { id: 'D', value: 'draw4', color: 'yellow' }, { id: 'E', value: 'prism', color: 'wild' },
    { id: 'F', value: 'skip', color: 'red' }, { id: 'G', value: '5', color: 'red' },
    { id: 'H', value: 'pulse', color: 'red' }, { id: 'I', value: 'swap', color: 'red' },
    { id: 'J', value: '7', color: 'green' },
  ];
  player(g, 'c').hand = [
    { id: 'K', value: 'wild4', color: 'wild' }, { id: 'L', value: 'draw2', color: 'blue' },
  ];
  assert.deepEqual(view(g, 'a').playable, ['A', 'C']);
  invalid(g, 'a', { type: 'play', card: 'B' });
  act(g, 'a', { type: 'play', card: 'A', amount: 10000, color: 'yellow' });
  assert.deepEqual([g.turn, g.pending, g.color], ['b', 2, 'red']);
  assert.deepEqual(view(g, 'b').playable, ['D']);
  for (const card of 'EFGHIJ') invalid(g, 'b', { type: 'play', card, color: 'blue' });
  act(g, 'b', { type: 'play', card: 'D' });
  assert.deepEqual([g.turn, g.pending, g.color], ['c', 6, 'yellow']);
  assert.deepEqual(view(g, 'c').playable, ['K', 'L']);
  for (const color of [undefined, 'wild', null, ['blue'], 'purple'])
    invalid(g, 'c', { type: 'play', card: 'K', color });
  act(g, 'c', { type: 'play', card: 'K', color: 'green' });
  assert.deepEqual([g.turn, g.pending, g.color], ['a', 10, 'green']);
  assert.deepEqual(g.draws, []);
  assert.deepEqual(view(g, 'a').playable, ['B', 'C']);
  act(g, 'a', { type: 'draw', amount: 1 });
  assert.deepEqual([g.turn, g.pending, g.color], ['b', 0, 'green']);
  assert.equal(player(g, 'a').hand.length, 12);
  assert.deepEqual(view(g, 'b').playable, ['E', 'J']);
  const observer = view(g, 'c');
  assert.deepEqual(observer.draws, [{ uid: 'a', count: 10 }]);
  observer.draws[0].count = 999;
  assert.deepEqual(view(g, 'b').draws, [{ uid: 'a', count: 10 }]);
  invalid(g, 'b', { type: 'play', card: 'F' });
  act(g, 'b', { type: 'play', card: 'J' });
  assert.deepEqual(g.draws, []);
});

test('待罚抽者离席则传给下一位，超时全额摸牌，结束时不留罚抽状态', () => {
  const g = shift();
  g.players[0].hand.push({ id: 'A', value: 'wild4', color: 'wild' });
  g.players[2].hand.push({ id: 'C', value: 'draw2', color: 'blue' });
  act(g, 'a', { type: 'play', card: 'A', color: 'yellow' });
  leave(g, 'b');
  assert.deepEqual([g.turn, g.pending], ['c', 4]);
  act(g, 'c', { type: 'play', card: 'C' });
  assert.deepEqual([g.turn, g.pending], ['a', 6]);
  timeout(g);
  assert.deepEqual([g.turn, g.pending], ['c', 0]);
  assert.deepEqual(g.draws, [{ uid: 'a', count: 6 }]);
  assert.match(player(g, 'a').last, /超时.*6/);
  g.players[2].hand.push({ id: 'D', value: 'draw2', color: 'red' });
  act(g, 'c', { type: 'play', card: 'D' });
  leave(g, 'a');
  assert.deepEqual([g.done, g.pending, g.draws], [true, 0, []]);
});

test('最后一张加牌直接结清叠加，牌库不足只摸实有张数并保留桌面牌', () => {
  for (const low of [false, true]) {
    const g = shift();
    g.players[0].hand.push({ id: 'A', value: 'draw4', color: g.color });
    g.players[1].hand = [{ id: 'B', value: 'wild4', color: 'wild' }];
    if (low) g.deck = g.deck.slice(0, 1);
    act(g, 'a', { type: 'play', card: 'A' });
    act(g, 'b', { type: 'play', card: 'B', color: 'blue' });
    assert.deepEqual(g.winners, ['b']);
    assert.deepEqual([g.top.id, g.turn, g.pending], ['B', null, 0]);
    assert.deepEqual(view(g, 'a').draws, [{ uid: 'c', count: low ? 3 : 8 }]);
    assert.equal(g.players[2].hand.length, low ? 9 : 14);
    if (low) assert.match(g.log.at(-1).text, /牌堆已空/);
    invalid(g, 'c', { type: 'draw' });
  }
});

test('变色风暴牌堆回收但保留桌面牌，全员挂机也可正常结束', () => {
  const g = shift();
  const start = g.top;
  const initial = [start, ...g.deck, ...g.players.flatMap(p => p.hand)];
  for (const [value, n] of Object.entries({ skip: 8, draw2: 8, draw4: 4, wild4: 4 }))
    assert.equal(initial.filter(c => c.value === value).length, n);
  g.players[0].hand[0].color = g.color;
  g.players[0].hand[0].value = '3';
  act(g, 'a', { type: 'play', card: g.players[0].hand[0].id });
  g.players[2].hand.push(...g.deck.splice(0));
  play(g, 'draw');
  assert.deepEqual(g.players[1].hand.at(-1), start);
  for (let i = 0; i < 3; i++) timeout(g);
  assert.equal(g.done, true);
  const all = [g.top, ...g.deck, ...g.discards, ...g.players.flatMap(p => p.hand)];
  assert.equal(new Set(all.map(c => c.id)).size, deckSize);
  assert.equal(all.length, deckSize);
});

test('2 到 8 人合法操作均可完成，筹码与牌张守恒', () => {
  for (let n = 2; n <= 8; n++) {
    const ids = [...'abcdefgh'].slice(0, n);
    const g = poker(n);
    while (!g.done && g.seq < 80) {
      const o = options(g);
      if (o.canRaise && g.seq < 35 && g.seq % 5 === 1) play(g, 'raise', o.minRaise);
      else play(g, o.call ? 'call' : 'check');
      assert.equal(sum(g, 'stack') + (g.done ? 0 : g.pot), n * 1000);
      assert.equal(sum(g, 'total'), g.pot);
    }
    assert.ok(g.done && g.winners.length > 0);
    const h = createGame('shift', ids);
    while (!h.done && h.seq < 400) {
      const card = view(h, h.turn).playable[0];
      if (card && h.seq < 250) act(h, h.turn, { type: 'play', card, color: 'blue' });
      else play(h, 'draw');
      const all = [h.top, ...h.deck, ...h.discards, ...h.players.flatMap(p => p.hand)];
      assert.equal(new Set(all.map(c => c.id)).size, deckSize);
      assert.equal(all.length, deckSize);
    }
    assert.ok(h.done && h.winners.length > 0);
  }
});
