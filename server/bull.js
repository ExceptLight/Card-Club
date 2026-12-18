import { randomBytes, randomInt } from 'node:crypto';
import { finish, note, shuffle } from './games.js';

const VALID_TARGETS = new Set([33, 66, 99]);
const HAND_SIZE = 10;
const ROW_COUNT = 4;
const ROW_LIMIT = 5;

export function bullValue(num) {
  if (num === 55) return 7;
  if (num % 11 === 0) return 5;
  if (num % 10 === 0) return 3;
  if (num % 5 === 0) return 2;
  return 1;
}

function rowBulls(row) {
  return row.reduce((sum, c) => sum + c.bulls, 0);
}

function buildDeck() {
  const prefix = randomBytes(5).toString('hex');
  const cards = [];
  for (let n = 1; n <= 104; n++) {
    cards.push({ id: prefix + '-' + String(n).padStart(3, '0'), num: n, bulls: bullValue(n) });
  }
  return shuffle(cards);
}

const activePlayers = g => g.players.filter(p => !p.left);

function openPickPhase(g) {
  const active = activePlayers(g);
  if (active.length <= 1) return conclude(g);
  if (active.every(p => p.hand.length === 0)) {
    const maxed = active.some(p => p.score >= g.target);
    if (maxed) return conclude(g);
    return dealRound(g);
  }
  g.trick++;
  g.phase = 'pick';
  g.turn = null;
  g.picks = Object.create(null);
  g.pendingPicks = active.filter(p => p.hand.length > 0).map(p => p.id);
  g.queue = [];
  g.revealed = [];
  g.activeItem = null;
  g.chooser = null;
  g.eat = null;
  if (!g.pendingPicks.length) return dealRound(g);
}

function dealRound(g) {
  const active = activePlayers(g);
  if (active.length <= 1) return conclude(g);
  const deck = buildDeck();
  const starters = deck.splice(-ROW_COUNT).sort((a, b) => a.num - b.num);
  g.rows = starters.map(c => [c]);
  for (const p of g.players) {
    if (p.left) {
      p.hand = [];
      continue;
    }
    p.hand = deck.splice(-HAND_SIZE).sort((a, b) => a.num - b.num);
    p.last = '';
  }
  g.round++;
  g.trick = 0;
  g.fx = null;
  note(g, null, '第 ' + g.round + ' 局发牌 · 每人 10 张，满 ' + g.target + ' 牛头结算');
  openPickPhase(g);
}

function conclude(g) {
  const active = activePlayers(g);
  g.phase = 'finished';
  g.turn = null;
  g.pendingPicks = [];
  g.queue = [];
  g.chooser = null;
  g.activeItem = null;
  for (const p of g.players) p.hand = [];
  if (!active.length) {
    note(g, null, '无人留在桌上，本局流局');
    return finish(g, []);
  }
  const minScore = Math.min(...active.map(p => p.score));
  const winners = active.filter(p => p.score === minScore);
  note(g, null, '本局结束 · 最低 ' + minScore + ' 牛头获胜');
  finish(g, winners);
}

export function start(g, _first, _stacks, config = {}) {
  g.target = VALID_TARGETS.has(config?.target) ? config.target : 66;
  g.round = 0;
  g.trick = 0;
  g.rows = [];
  g.picks = Object.create(null);
  g.pendingPicks = [];
  g.queue = [];
  g.revealed = [];
  g.activeItem = null;
  g.chooser = null;
  g.eat = null;
  g.fx = null;
  for (const p of g.players) {
    p.score = 0;
    p.hand = [];
  }
  dealRound(g);
}

function findTargetRow(rows, num) {
  let bestIdx = -1;
  let bestLast = -1;
  for (let i = 0; i < rows.length; i++) {
    const last = rows[i].at(-1).num;
    if (last < num && last > bestLast) {
      bestLast = last;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function eatRow(g, player, rowIndex, placedCard, kind) {
  const eaten = g.rows[rowIndex].slice();
  const bulls = rowBulls(eaten);
  player.score += bulls;
  g.rows[rowIndex] = [placedCard];
  g.eat = {
    uid: player.id,
    rowIndex,
    cards: eaten.map(c => ({ ...c })),
    placed: { ...placedCard },
    bulls,
    scoreAfter: player.score,
    kind,
  };
  g.fx = { type: 'eat', uid: player.id, rowIndex, bulls, kind, card: { ...placedCard } };
  const reason = kind === 'sixth' ? '放第 6 张，整列全吞' : '选吃第 ' + (rowIndex + 1) + ' 列';
  note(g, player, '出 ' + placedCard.num + ' · ' + reason + ' +' + bulls + ' 牛头（累计 ' + player.score + '）');
}

function stepResolve(g) {
  g.eat = null;
  g.chooser = null;
  g.activeItem = null;

  // Drop entries for players who left mid-resolution
  while (g.queue.length) {
    const head = g.queue[0];
    const p = g.players.find(q => q.id === head.uid);
    if (!p || p.left) {
      g.queue.shift();
      continue;
    }
    break;
  }

  if (!g.queue.length) {
    return openPickPhase(g);
  }

  const item = g.queue[0];
  const player = g.players.find(q => q.id === item.uid);
  const rowIdx = findTargetRow(g.rows, item.card.num);

  if (rowIdx < 0) {
    // Card is smaller than all 4 rows -> player must choose a row to eat
    g.phase = 'choose';
    g.turn = player.id;
    g.activeItem = item;
    g.chooser = { uid: player.id, card: { ...item.card } };
    g.fx = { type: 'choose', uid: player.id, card: { ...item.card } };
    note(g, player, '出 ' + item.card.num + '（小于全部列尾），请选择吃走一列');
    return;
  }

  g.queue.shift();
  g.activeItem = item;
  const row = g.rows[rowIdx];

  if (row.length >= ROW_LIMIT) {
    g.phase = 'eat';
    g.turn = null;
    eatRow(g, player, rowIdx, item.card, 'sixth');
    return;
  }

  row.push(item.card);
  g.phase = 'resolve';
  g.turn = null;
  g.fx = { type: 'place', uid: player.id, rowIndex: rowIdx, colIndex: row.length - 1, card: { ...item.card } };
  note(g, player, '出 ' + item.card.num + ' → 接在第 ' + (rowIdx + 1) + ' 列');
}

function enterResolution(g) {
  const entries = [];
  for (const p of activePlayers(g)) {
    const card = g.picks[p.id];
    if (!card) continue;
    const idx = p.hand.findIndex(c => c.id === card.id);
    if (idx >= 0) p.hand.splice(idx, 1);
    entries.push({ uid: p.id, card });
  }
  entries.sort((a, b) => a.card.num - b.card.num);
  g.picks = Object.create(null);
  g.pendingPicks = [];
  g.queue = entries;
  g.revealed = entries.map(e => ({ uid: e.uid, card: { ...e.card } }));
  stepResolve(g);
}

export function play(g, p, action, expired = false) {
  if (g.phase === 'resolve' || g.phase === 'eat') {
    if (!expired) throw new Error('正在依次放牌结算中');
    if (activePlayers(g).length <= 1) return conclude(g);
    return stepResolve(g);
  }

  if (g.phase === 'pick') {
    if (expired) {
      for (const uid of [...g.pendingPicks]) {
        const pl = g.players.find(q => q.id === uid);
        if (!pl || pl.left || !pl.hand.length) continue;
        const chosen = pl.hand[randomInt(pl.hand.length)];
        g.picks[uid] = chosen;
        pl.last = '超时暗选';
      }
      g.pendingPicks = [];
      return enterResolution(g);
    }

    if (action.type !== 'pick') throw new Error('请选择一张要暗出的牌');
    if (!p || !g.pendingPicks.includes(p.id)) throw new Error('你已经完成本轮选牌');
    const card = p.hand.find(c => c.id === action.card);
    if (!card) throw new Error('你的手牌中没有这张牌');
    g.picks[p.id] = card;
    g.pendingPicks = g.pendingPicks.filter(id => id !== p.id);
    p.last = '已暗选';
    if (!g.pendingPicks.length) {
      return enterResolution(g);
    }
    return;
  }

  if (g.phase === 'choose') {
    if (!g.chooser) return stepResolve(g);
    if (action.seq !== undefined && action.seq !== g.seq) {
      throw new Error('牌局已经变化，请重新选择');
    }
    let rowIdx;
    if (expired) {
      let best = 0;
      let minB = rowBulls(g.rows[0]);
      for (let i = 1; i < g.rows.length; i++) {
        const b = rowBulls(g.rows[i]);
        if (b < minB) { minB = b; best = i; }
      }
      rowIdx = best;
    } else {
      if (action.type !== 'chooseRow') throw new Error('请选择要吃走的一列');
      rowIdx = action.row;
      if (!Number.isInteger(rowIdx) || rowIdx < 0 || rowIdx >= ROW_COUNT) {
        throw new Error('请选择有效的牌列（1～4）');
      }
    }
    const item = g.queue.shift();
    const actor = g.players.find(q => q.id === item.uid);
    g.chooser = null;
    g.phase = 'eat';
    g.turn = null;
    eatRow(g, actor, rowIdx, item.card, 'choose');
    return;
  }

  throw new Error('无效的操作');
}

export function leave(g, p) {
  p.hand = [];
  delete g.picks[p.id];
  g.pendingPicks = g.pendingPicks.filter(id => id !== p.id);
  g.queue = g.queue.filter(item => item.uid !== p.id);
  note(g, p, '离席');

  if (activePlayers(g).length <= 1) {
    if (g.phase === 'eat') return;
    return conclude(g);
  }

  if (g.phase === 'pick' && !g.pendingPicks.length) {
    return enterResolution(g);
  }
  if (g.phase === 'choose' && g.chooser?.uid === p.id) {
    g.chooser = null;
    return stepResolve(g);
  }
}

export function view(g, uid) {
  const me = g.players.find(p => p.id === uid && !p.left);
  const myPick = g.phase === 'pick' && me && g.picks[uid] ? { ...g.picks[uid] } : null;
  const queuedIds = new Set(g.queue.map(item => item.uid));
  return {
    phase: g.phase,
    round: g.round,
    trick: g.trick,
    target: g.target || 66,
    rows: g.rows.map(row => row.map(c => ({ ...c }))),
    pendingPicks: [...g.pendingPicks],
    myPick,
    revealed: g.revealed.map(item => ({
      uid: item.uid,
      card: { ...item.card },
      done: !queuedIds.has(item.uid) && g.activeItem?.uid !== item.uid,
      active: g.activeItem?.uid === item.uid,
    })),
    chooser: g.chooser ? { uid: g.chooser.uid, card: { ...g.chooser.card } } : null,
    eat: g.eat ? {
      ...g.eat,
      cards: g.eat.cards.map(c => ({ ...c })),
      placed: { ...g.eat.placed },
    } : null,
    fx: g.fx ? { ...g.fx, ...(g.fx.card ? { card: { ...g.fx.card } } : {}) } : null,
    hand: me ? me.hand.map(c => ({ ...c })) : [],
    players: g.players.map(({ id, left, score, hand, last }) => ({
      id, left, score, count: hand.length, last,
      picked: g.phase === 'pick' && !left && !g.pendingPicks.includes(id),
    })),
  };
}
