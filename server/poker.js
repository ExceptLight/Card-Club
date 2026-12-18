import { finish, note, shuffle } from './games.js';

const RANKS = '23456789TJQKA';
const HANDS = ['高牌', '一对', '两对', '三条', '顺子', '同花', '葫芦', '四条', '同花顺', '皇家同花顺'];
const STREET = { 0: 'preflop', 3: 'flop', 4: 'turn', 5: 'river' };
const STREET_NAMES = { 3: '翻牌', 4: '转牌', 5: '河牌' };

// Higher categories outrank all possible kickers. Pad to five base-15 digits.
function score(category, ...ranks) {
  for (let i = 0; i < 5; i++) category = category * 15 + (ranks[i] || 0);
  return category;
}

function five(cards) {
  const ranks = cards.map(c => RANKS.indexOf(c[0]) + 2).sort((a, b) => b - a);
  const flush = cards.every(c => c[1] === cards[0][1]);
  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  if (counts.size === 5) {
    const high = ranks[0] - ranks[4] === 4 ? ranks[0] :
      ranks[0] === 14 && ranks[1] === 5 ? 5 : 0;
    if (high && flush) return score(high === 14 ? 9 : 8, high);
    if (flush) return score(5, ...ranks);
    if (high) return score(4, high);
    return score(0, ...ranks);
  }
  const groups = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const n = groups[0][1], m = groups[1][1];
  const category = n === 4 ? 7 : n === 3 ? (m === 2 ? 6 : 3) : m === 2 ? 2 : 1;
  return score(category, ...groups.map(([rank]) => rank));
}

// Select the best five, including the possibility of playing just the board.
export function rankHand(cards) {
  let best = -1;
  let bestCards = [];
  for (let a = 0; a < cards.length - 4; a++)
    for (let b = a + 1; b < cards.length - 3; b++)
      for (let c = b + 1; c < cards.length - 2; c++)
        for (let d = c + 1; d < cards.length - 1; d++)
          for (let e = d + 1; e < cards.length; e++) {
            const combo = [cards[a], cards[b], cards[c], cards[d], cards[e]];
            const val = five(combo);
            if (val > best) {
              best = val;
              bestCards = combo;
            }
          }
  const category = Math.floor(best / (15 ** 5));
  return { score: best, category, name: HANDS[category], cards: bestCards };
}

function clockwise(g, id) {
  const i = g.players.findIndex(p => p.id === id);
  return [...g.players.slice(i + 1), ...g.players.slice(0, i + 1)];
}

function commit(g, p, amount) {
  p.stack -= amount;
  p.total += amount;
  p.bet += amount;
  g.pot += amount;
  p.allIn = p.stack === 0;
}

function postBlind(g, p, amount, label) {
  commit(g, p, Math.min(p.stack, amount));
  note(g, p, label + ' ' + p.bet + (p.allIn ? ' 全下' : ''));
}

export function start(g, dealerId, stacks) {
  if (stacks !== undefined && (!stacks || typeof stacks !== 'object' || Array.isArray(stacks)))
    throw new Error('起始筹码格式不正确');
  const order = clockwise(g, dealerId);
  const sb = g.players.length === 2 ? order.at(-1) : order[0];
  const bb = g.players.length === 2 ? order[0] : order[1];
  Object.assign(g, {
    stage: 'preflop', dealer: dealerId, sb: sb.id, bb: bb.id, smallBlind: 10, bigBlind: 20,
    board: [], pot: 0, bet: 20, raiseSize: 20,
    deck: shuffle([...RANKS].flatMap(r => [...'shdc'].map(s => r + s))),
  });
  let chips = 0;
  for (const p of order) {
    if (stacks !== undefined && !Object.hasOwn(stacks, p.id)) throw new Error('参赛者缺少起始筹码');
    const stack = stacks === undefined ? 1000 : stacks[p.id];
    if (!Number.isSafeInteger(stack) || stack <= 0 || !Number.isSafeInteger(chips + stack))
      throw new Error('参赛者的起始筹码必须为正整数，且总额不能超出安全范围');
    chips += stack;
    Object.assign(p, {
      startingStack: stack, stack, total: 0, bet: 0, folded: false, allIn: false, actedAt: null,
      cards: [g.deck.pop(), g.deck.pop()], handName: '', handScore: 0, handCategory: -1, bestCards: [], win: 0,
    });
  }
  // Keep the nominal bring-in at 20 while two players can still bet.
  // When only one can act, advance() caps the call at the actual live bet.
  postBlind(g, sb, g.smallBlind, '小盲');
  postBlind(g, bb, g.bigBlind, '大盲');
  advance(g, bb.id);
}

function options(g, p) {
  const maxRaise = p.bet + p.stack;
  // An incomplete all-in raise only reopens betting after enough cumulative raises.
  const reopened = p.actedAt === null || g.bet - p.actedAt >= g.raiseSize;
  const opponent = g.players.some(q => q !== p && !q.folded && !q.allIn);
  return {
    call: Math.min(p.stack, g.bet - p.bet),
    minRaise: Math.min(maxRaise, g.bet + g.raiseSize),
    maxRaise, canRaise: maxRaise > g.bet && reopened && opponent,
  };
}

export function play(g, p, action, expired = false) {
  const opts = options(g, p);
  const type = expired ? (opts.call ? 'fold' : 'check') : action.type;
  const prefix = expired ? '超时' : '';
  switch (type) {
    case 'fold':
      p.folded = true;
      note(g, p, prefix + '弃牌');
      break;
    case 'check':
      if (opts.call) throw new Error('需要跟注或弃牌');
      note(g, p, prefix + '过牌');
      break;
    case 'call':
      if (!opts.call) throw new Error('现在可以过牌');
      commit(g, p, opts.call);
      note(g, p, (p.allIn ? '全下跟注 ' : '跟注 ') + opts.call);
      break;
    case 'raise': {
      const amount = action.amount;
      if (!opts.canRaise) throw new Error('当前无法加注');
      if (!Number.isSafeInteger(amount) || amount < opts.minRaise || amount > opts.maxRaise)
        throw new Error('加注总额应在 ' + opts.minRaise + ' 到 ' + opts.maxRaise + ' 之间');
      const wasBet = g.bet > 0;
      commit(g, p, amount - p.bet);
      g.raiseSize = Math.max(g.raiseSize, amount - g.bet);
      g.bet = amount;
      note(g, p, (p.allIn ? '全下 ' : wasBet ? '加注到 ' : '下注 ') + amount);
      break;
    }
    default: throw new Error('无效的扑克操作');
  }
  p.actedAt = g.bet;
  advance(g, p.id);
}

export function leave(g, p) {
  // A committed all-in hand remains eligible to win at showdown.
  if (!p.allIn) p.folded = true;
  note(g, p, p.allIn ? '全下后离席' : '离席');
  const i = g.players.findIndex(q => q.id === g.turn);
  advance(g, g.players.at(i - 1).id);
}

function advance(g, after) {
  const live = g.players.filter(p => !p.folded);
  if (live.length === 1) return settle(g, live);
  const actors = live.filter(p => !p.allIn);
  while (true) {
    if (actors.length === 1) {
      const otherBet = Math.max(...live.filter(p => p !== actors[0]).map(p => p.bet));
      if (actors[0].bet < otherBet) {
        g.bet = otherBet;
        g.turn = actors[0].id;
        return;
      }
    } else if (actors.length > 1) {
      const next = clockwise(g, after).find(p =>
        !p.folded && !p.allIn && (p.actedAt === null || p.bet < g.bet));
      if (next) {
        g.turn = next.id;
        return;
      }
    }
    if (g.board.length === 5) return settle(g, live);
    // No more betting if everyone else is all-in. Run out the remaining board.
    g.deck.pop();
    const count = g.board.length ? 1 : 3;
    for (let i = 0; i < count; i++) g.board.push(g.deck.pop());
    g.stage = STREET[g.board.length];
    note(g, null, STREET_NAMES[g.board.length]);
    g.bet = 0;
    g.raiseSize = g.bigBlind;
    for (const p of g.players) {
      p.bet = 0;
      p.actedAt = null;
      if (!p.folded && !p.allIn) p.last = '';
    }
    after = g.dealer;
  }
}

function settle(g, live) {
  const showdown = live.length > 1;
  g.stage = showdown ? 'showdown' : 'end';
  const ranks = new Map();
  for (const p of live) {
    if (showdown) {
      const rank = rankHand([...p.cards, ...g.board]);
      p.handName = rank.name;
      p.handScore = rank.score;
      p.handCategory = rank.category;
      p.bestCards = rank.cards;
      ranks.set(p, rank.score);
    } else ranks.set(p, 0);
  }

  // Return uncalled chips. Contributions of folded players stay in contested pots.
  const [high, second] = [...g.players].sort((a, b) => b.total - a.total);
  const refund = high.total - second.total;
  high.stack += refund;
  high.total -= refund;
  high.bet = Math.max(0, high.bet - refund);
  g.pot -= refund;
  g.bet = Math.max(...g.players.map(p => p.bet));

  const order = clockwise(g, g.dealer).filter(p => !p.folded);
  const levels = [...new Set(g.players.map(p => p.total))].sort((a, b) => a - b);
  const liveCap = Math.max(...live.map(p => p.total));
  let previous = 0;
  for (const level of levels) {
    const size = (level - previous) * g.players.filter(p => p.total >= level).length;
    previous = level;
    if (!size) continue;
    const eligible = order.filter(p => p.total >= Math.min(level, liveCap));
    const best = Math.max(...eligible.map(p => ranks.get(p)));
    const winners = eligible.filter(p => ranks.get(p) === best);
    winners.forEach((p, i) => {
      // Odd chips go clockwise from the button.
      const share = Math.floor(size / winners.length) + (i < size % winners.length ? 1 : 0);
      p.win += share;
      p.stack += share;
    });
  }

  const winners = order.filter(p => p.win);
  for (const p of winners) note(g, p, (p.handName ? p.handName + '，' : '') + '赢得 ' + p.win);
  finish(g, winners);
}

export function view(g, uid) {
  const { stage, pot, bet, dealer, sb, bb, smallBlind, bigBlind } = g;
  const me = g.players.find(p => p.id === uid);
  return {
    stage, board: [...g.board], pot, bet, dealer, sb, bb, smallBlind, bigBlind,
    options: me && uid === g.turn ? options(g, me) : null,
    players: g.players.map(p => {
      const { id, left, startingStack, stack, bet, total, folded, allIn, handName, handScore, handCategory, bestCards, win, last } = p;
      const visible = p === me || (stage === 'showdown' && !folded);
      const shown = stage === 'showdown' && !folded;
      return {
        id, left, startingStack, stack, bet, total, folded, allIn, handName, win, last,
        handScore: shown ? (handScore || 0) : 0,
        handCategory: shown ? (handCategory ?? -1) : -1,
        bestCards: shown && bestCards ? [...bestCards] : [],
        cards: visible ? [...p.cards] : [],
      };
    }),
  };
}
