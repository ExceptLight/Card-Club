import { finish, note, shuffle } from './games.js';

const COLORS = ['red', 'blue', 'green', 'yellow'];
const PENALTIES = { draw2: 2, draw4: 4, wild4: 4 };
const LABELS = {
  red: '红', blue: '蓝', green: '绿', yellow: '黄', wild: '',
  pulse: '脉冲', swap: '回旋', prism: '棱镜',
  skip: '禁止', draw2: '+2', draw4: '+4', wild4: '变色 +4',
};

function buildDeck() {
  const deck = [];
  function add(color, value) {
    deck.push({ id: String(deck.length + 1), color, value });
  }
  for (const color of COLORS) {
    for (let i = 0; i < 2; i++) {
      for (let n = 0; n < 10; n++) add(color, String(n));
      add(color, 'swap');
      add(color, 'skip');
      add(color, 'draw2');
    }
    add(color, 'pulse');
    add(color, 'draw4');
  }
  for (let i = 0; i < 6; i++) add('wild', 'prism');
  for (let i = 0; i < 4; i++) add('wild', 'wild4');
  return shuffle(deck);
}

export function start(g, first) {
  const deck = buildDeck();
  const [top] = deck.splice(deck.findIndex(c => !LABELS[c.value]), 1);
  for (const p of g.players) p.hand = deck.splice(-6);
  Object.assign(g, {
    deck, top, discards: [], color: top.color, direction: 1, turn: first, passes: 0,
    pending: 0, draws: [], fx: null,
  });
  note(g, null, '按颜色、数字或符号接牌，先出完获胜');
}

function legal(g, card) {
  if (g.pending) return Object.hasOwn(PENALTIES, card.value);
  return card.color === 'wild' || card.color === g.color || card.value === g.top.value;
}

function next(g, player) {
  const n = g.players.length;
  let i = g.players.indexOf(player);
  for (let k = 0; k < n; k++) {
    i = (i + g.direction + n) % n;
    if (!g.players[i].left) return g.players[i];
  }
}

// Draw events contain only counts, so all seats can animate the same action
// without exposing any newly dealt card to another player.
function draw(g, p, wanted = 1) {
  let count = 0;
  while (count < wanted) {
    if (!g.deck.length) g.deck = shuffle(g.discards.splice(0));
    if (!g.deck.length) break;
    p.hand.push(g.deck.pop());
    count++;
  }
  if (count) g.draws.push({ uid: p.id, count });
  return count;
}

function takePenalty(g, p) {
  const amount = g.pending;
  const drawn = draw(g, p, amount);
  g.pending = 0;
  p.last = '罚抽 ' + drawn + ' 张' + (drawn < amount ? '，牌堆已空' : '');
  return drawn;
}

export function play(g, p, action, expired = false) {
  const active = g.players.filter(q => !q.left);
  if (expired || action.type === 'draw') {
    g.draws = [];
    g.fx = null;
    const penalty = g.pending;
    const drawn = penalty ? takePenalty(g, p) : draw(g, p);
    note(g, p, (expired ? '超时' : '') + (penalty ? p.last : drawn ? '摸一张' : '无牌可摸，跳过'));
    g.passes = drawn ? 0 : g.passes + 1;
    if (g.passes >= active.length) {
      note(g, null, '牌堆耗尽且全员跳过，手牌最少者获胜');
      const min = Math.min(...active.map(q => q.hand.length));
      return finish(g, active.filter(q => q.hand.length === min));
    }
  } else if (action.type === 'play') {
    const index = p.hand.findIndex(c => c.id === action.card);
    if (index < 0) throw new Error('你的手牌中没有这张牌');
    const card = p.hand[index];
    if (!legal(g, card)) throw new Error(g.pending ? '请接加牌，或摸 ' + g.pending + ' 张' : '请按颜色、数字或符号接牌');
    if (card.color === 'wild' && !COLORS.includes(action.color))
      throw new Error('请选择下一个颜色');

    g.draws = [];
    g.fx = null;
    g.passes = 0;
    p.hand.splice(index, 1);
    g.discards.push(g.top);
    g.top = card;
    g.color = card.color === 'wild' ? action.color : card.color;
    let text = '打出' + LABELS[card.color] + (LABELS[card.value] || card.value);
    if (card.value === 'pulse') {
      const targets = active.filter(q => q !== p);
      for (const q of targets) if (draw(g, q)) q.last = '脉冲 +1';
      g.fx = { type: 'pulse', by: p.id, targets: targets.map(q => q.id) };
      text += '，对手各摸一张';
    }
    if (card.value === 'swap') {
      g.direction *= -1;
      const q = next(g, p);
      if (draw(g, q)) q.last = '回旋 +1';
      text += '，反向且下家摸一张';
    }
    if (card.color === 'wild') text += '，切换到' + LABELS[g.color] + '色';
    const target = next(g, p);
    if (card.value === 'skip') {
      target.last = '被跳过';
      g.fx = { type: 'skip', by: p.id, target: target.id };
      text += '，跳过下家';
    }
    if (PENALTIES[card.value]) {
      g.pending += PENALTIES[card.value];
      if (p.hand.length) text += '，累计 +' + g.pending;
      else {
        takePenalty(g, target);
        text += '，下家' + target.last;
      }
    }
    note(g, p, text);
    if (!p.hand.length) return finish(g, [p]);
    g.turn = card.value === 'skip' ? next(g, target).id : target.id;
    return;
  } else throw new Error('无效的接牌操作');
  g.turn = next(g, p).id;
}

export function leave(g, p) {
  g.deck = shuffle(g.deck.concat(p.hand.splice(0)));
  g.draws = [];
  g.fx = null;
  g.passes = 0;
  note(g, p, '离席');
  const active = g.players.filter(q => !q.left);
  if (active.length === 1) {
    g.pending = 0;
    return finish(g, active);
  }
  if (p.id === g.turn) g.turn = next(g, p).id;
}

export function view(g, uid) {
  const hand = g.players.find(p => p.id === uid)?.hand ?? [];
  return {
    top: { ...g.top }, color: g.color, direction: g.direction, remaining: g.deck.length,
    pending: g.pending, draws: g.draws.map(event => ({ ...event })),
    fx: g.fx ? { ...g.fx, ...(g.fx.targets ? { targets: [...g.fx.targets] } : {}) } : null,
    hand: hand.map(c => ({ ...c })),
    playable: !g.done && g.turn === uid ? hand.filter(c => legal(g, c)).map(c => c.id) : [],
    players: g.players.map(({ id, left, hand, last }) => ({ id, left, count: hand.length, last })),
  };
}
