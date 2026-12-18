import { randomBytes, randomInt } from 'node:crypto';
import { finish, note, shuffle } from './games.js';

const SUITS = ['s', 'h', 'd', 'c'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K'];
const SUIT_SYMBOLS = { s: '♠', h: '♥', d: '♦', c: '♣' };
const VALID_LIVES = new Set([2, 3, 5]);
const HAND_SIZE = 4;
const LIMIT = 99;

const alive = p => !p.left && p.lives > 0;

function rankLabel(rank) {
  return rank === 'T' ? '10' : rank;
}

function cardLabel(card) {
  return SUIT_SYMBOLS[card.suit] + rankLabel(card.rank);
}

function buildDeck() {
  const prefix = randomBytes(6).toString('hex');
  const cards = [];
  let i = 0;
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      cards.push({ id: prefix + '-' + i++, rank, suit });
    }
  }
  return shuffle(cards);
}

export function cardDeltas(total, card) {
  switch (card.rank) {
    case 'A': {
      const opts = [];
      if (total + 1 <= LIMIT) opts.push(1);
      if (total + 11 <= LIMIT) opts.push(11);
      return opts;
    }
    case '4':
    case '9':
    case 'J':
      return [0];
    case 'T':
      return [-10];
    case 'Q':
      return [-20];
    case 'K':
      return [LIMIT - total];
    default: {
      const n = Number(card.rank);
      return total + n <= LIMIT ? [n] : [];
    }
  }
}

export function isPlayable(total, card) {
  return cardDeltas(total, card).length > 0;
}

function nextAlive(g, fromPlayer, steps = 1) {
  const n = g.players.length;
  let idx = typeof fromPlayer === 'string'
    ? g.players.findIndex(p => p.id === fromPlayer)
    : g.players.indexOf(fromPlayer);
  if (idx < 0) idx = 0;
  let found = null;
  let remaining = steps;
  for (let k = 0; k < n * Math.max(2, steps + 1); k++) {
    idx = (idx + g.direction + n) % n;
    if (alive(g.players[idx])) {
      found = g.players[idx];
      remaining--;
      if (remaining <= 0) return found;
    }
  }
  return found;
}

function drawOne(g, p) {
  if (!g.deck.length && g.discards.length) {
    g.deck = shuffle(g.discards.splice(0));
  }
  if (!g.deck.length) return false;
  p.hand.push(g.deck.pop());
  return true;
}

function dealRound(g, firstId) {
  const deck = buildDeck();
  for (const p of g.players) {
    p.hand = alive(p) ? deck.splice(-HAND_SIZE) : [];
    if (alive(p)) p.last = '';
  }
  g.round++;
  g.deck = deck;
  g.discards = [];
  g.top = null;
  g.total = 0;
  g.direction = 1;
  g.phase = 'play';
  g.bust = null;
  g.fx = null;
  g.turn = firstId;
  note(g, null, '第 ' + g.round + ' 轮 · 点数归零，逼近 99');
}

function end(g) {
  const winners = g.players.filter(alive);
  if (!winners.length) note(g, null, '场上无人存活，本局流局');
  g.phase = 'finished';
  g.bust = null;
  g.fx = null;
  for (const p of g.players) p.hand = [];
  finish(g, winners);
}

export function start(g, first, _stacks, config = {}) {
  const maxLives = VALID_LIVES.has(config?.lives) ? config.lives : 3;
  g.maxLives = maxLives;
  g.limit = LIMIT;
  for (const p of g.players) {
    p.lives = maxLives;
    p.hand = [];
  }
  g.round = 0;
  dealRound(g, first);
}

function triggerBust(g, p, expired) {
  const revealedHand = p.hand.map(c => ({ ...c }));
  p.lives = Math.max(0, p.lives - 1);
  p.hand = [];
  const eliminated = p.lives === 0;
  const text = (expired ? '超时爆点！' : '无牌可接，爆点！') + (eliminated ? '生命归零，出局' : '扣 1 命（剩 ' + p.lives + ' 命）');
  note(g, p, text);
  g.bust = {
    uid: p.id,
    hand: revealedHand,
    totalBefore: g.total,
    livesAfter: p.lives,
    maxLives: g.maxLives,
    eliminated,
    expired,
  };
  g.fx = { type: 'bust', by: p.id, total: g.total, eliminated };
  g.phase = 'bust';
  g.turn = null;
}

function applyCard(g, p, card, chosenChoice, expired) {
  const before = g.total;
  const opts = cardDeltas(before, card);
  if (!opts.length) throw new Error('打出这张牌会超过 99，无法出牌');

  let delta = opts[0];
  if (card.rank === 'A') {
    if (expired) {
      delta = opts[opts.length - 1];
    } else if (opts.length === 2) {
      if (chosenChoice !== 1 && chosenChoice !== 11) {
        throw new Error('请为 A 选择 +1 或 +11');
      }
      delta = chosenChoice;
    } else {
      if (chosenChoice !== undefined && chosenChoice !== opts[0]) {
        throw new Error('当前点数下 A 只能选择 +' + opts[0]);
      }
      delta = opts[0];
    }
  }

  const idx = p.hand.findIndex(c => c.id === card.id);
  p.hand.splice(idx, 1);
  if (g.top) g.discards.push(g.top);
  g.top = card;

  let after = before;
  let fxType = 'add';
  let fxLabel = '';
  let fxTarget = null;
  let detail = '';

  if (card.rank === 'K') {
    after = LIMIT;
    fxType = 'surge99';
    fxLabel = '直冲 99';
    detail = before === LIMIT ? '强行锁死 99！' : '直冲 99！';
  } else if (card.rank === 'Q') {
    after = Math.max(0, before - 20);
    fxType = 'cool';
    fxLabel = '-20';
    detail = '深冷 -20 → ' + after;
  } else if (card.rank === 'T') {
    after = Math.max(0, before - 10);
    fxType = 'cool';
    fxLabel = '-10';
    detail = '降压 -10 → ' + after;
  } else if (card.rank === '4') {
    g.direction *= -1;
    fxType = 'reverse';
    fxLabel = '反转';
    detail = '反转方向，点数维持 ' + after;
  } else if (card.rank === '9') {
    fxType = 'hold';
    fxLabel = '定格';
    detail = '定格 +0，点数维持 ' + after;
  } else if (card.rank === 'J') {
    fxType = 'skip';
    fxLabel = '跳过';
    const skipped = nextAlive(g, p, 1);
    if (skipped && skipped.id !== p.id) {
      skipped.last = '被跳过';
      fxTarget = skipped.id;
    }
    detail = '跳过下家，点数维持 ' + after;
  } else {
    after = before + delta;
    fxType = after === LIMIT ? 'surge99' : 'add';
    fxLabel = '+' + delta;
    detail = '+' + delta + ' → ' + after + (after === LIMIT ? '（满载 99！）' : '');
  }

  g.total = after;
  drawOne(g, p);

  g.fx = {
    type: fxType,
    by: p.id,
    card: { ...card },
    before,
    after,
    delta: after - before,
    label: fxLabel,
    ...(fxTarget ? { target: fxTarget } : {}),
  };

  note(g, p, (expired ? '超时打出 ' : '打出 ') + cardLabel(card) + ' · ' + detail);

  const nextSeat = card.rank === 'J' ? nextAlive(g, p, 2) : nextAlive(g, p, 1);
  g.turn = nextSeat ? nextSeat.id : p.id;
}

export function play(g, p, action, expired = false) {
  if (g.phase === 'bust') {
    if (!expired) throw new Error('正在结算爆点');
    if (g.players.filter(alive).length <= 1) return end(g);
    const busted = g.players.find(q => q.id === g.bust.uid);
    const starter = busted && alive(busted) ? busted : nextAlive(g, g.bust.uid, 1);
    return dealRound(g, starter.id);
  }

  if (action.seq !== undefined && action.seq !== g.seq) {
    throw new Error('牌局已经变化，请重新选择');
  }

  const playableCards = p.hand.filter(c => isPlayable(g.total, c));

  if (expired) {
    if (!playableCards.length) return triggerBust(g, p, true);
    const chosen = playableCards[randomInt(playableCards.length)];
    return applyCard(g, p, chosen, undefined, true);
  }

  if (action.type === 'bust') {
    if (playableCards.length) throw new Error('你还有可以打出的安全牌');
    return triggerBust(g, p, false);
  }

  if (action.type === 'play') {
    const card = p.hand.find(c => c.id === action.card);
    if (!card) throw new Error('你的手牌中没有这张牌');
    if (!playableCards.length) return triggerBust(g, p, false);
    return applyCard(g, p, card, action.choice, false);
  }

  throw new Error('无效的出牌操作');
}

export function leave(g, p) {
  g.deck = shuffle(g.deck.concat(p.hand.splice(0)));
  note(g, p, '离席');
  if (g.phase === 'bust') return;
  const remaining = g.players.filter(alive);
  if (remaining.length <= 1) return end(g);
  if (g.turn === p.id) {
    const nextSeat = nextAlive(g, p, 1);
    g.turn = nextSeat ? nextSeat.id : null;
  }
}

export function view(g, uid) {
  const me = g.players.find(p => p.id === uid && alive(p));
  const hand = me ? me.hand.map(c => ({ ...c })) : [];
  const playable = !g.done && g.phase === 'play' && g.turn === uid
    ? hand.filter(c => isPlayable(g.total, c)).map(c => c.id)
    : [];
  return {
    phase: g.phase,
    round: g.round,
    total: g.total,
    limit: g.limit || LIMIT,
    maxLives: g.maxLives || 3,
    direction: g.direction,
    remaining: g.deck.length,
    top: g.top ? { ...g.top } : null,
    fx: g.fx ? { ...g.fx, ...(g.fx.card ? { card: { ...g.fx.card } } : {}) } : null,
    bust: g.bust ? { ...g.bust, hand: g.bust.hand.map(c => ({ ...c })) } : null,
    hand,
    playable,
    players: g.players.map(({ id, left, lives, hand: h, last }) => ({
      id, left, lives, count: h.length, last,
    })),
  };
}
