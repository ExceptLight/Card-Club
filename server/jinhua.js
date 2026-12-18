import { finish, note, shuffle } from './games.js';

const RANKS = '23456789TJQKA';
const HANDS = ['散牌', '对子', '顺子', '金花', '同花顺', '豹子'];
const UNIT_STEPS = [10, 20, 40, 80, 100];
const ANTE = 10;
const MAX_ROUNDS = 15;

function scoreTuple(category, r1, r2, r3) {
  return ((category * 16 + r1) * 16 + r2) * 16 + r3;
}

export function rankJinhua(cards) {
  const ranks = cards.map(c => RANKS.indexOf(c[0]) + 2).sort((a, b) => b - a);
  const suits = cards.map(c => c[1]);
  const flush = suits[0] === suits[1] && suits[1] === suits[2];
  const isA23 = ranks[0] === 14 && ranks[1] === 3 && ranks[2] === 2;
  const straight = isA23 || (ranks[0] - ranks[1] === 1 && ranks[1] - ranks[2] === 1);
  const special235 = !flush && ranks[0] === 5 && ranks[1] === 3 && ranks[2] === 2;

  if (ranks[0] === ranks[1] && ranks[1] === ranks[2]) {
    return { category: 5, score: scoreTuple(5, ranks[0], ranks[1], ranks[2]), name: HANDS[5], special235: false };
  }
  if (flush && straight) {
    const high = isA23 ? 3 : ranks[0];
    return { category: 4, score: scoreTuple(4, high, 0, 0), name: HANDS[4], special235: false };
  }
  if (flush) {
    return { category: 3, score: scoreTuple(3, ranks[0], ranks[1], ranks[2]), name: HANDS[3], special235: false };
  }
  if (straight) {
    const high = isA23 ? 3 : ranks[0];
    return { category: 2, score: scoreTuple(2, high, 0, 0), name: HANDS[2], special235: false };
  }
  if (ranks[0] === ranks[1] || ranks[1] === ranks[2]) {
    const pair = ranks[1];
    const kicker = ranks[0] === ranks[1] ? ranks[2] : ranks[0];
    return { category: 1, score: scoreTuple(1, pair, kicker, 0), name: HANDS[1], special235: false };
  }
  return { category: 0, score: scoreTuple(0, ranks[0], ranks[1], ranks[2]), name: HANDS[0], special235 };
}

// Compare two hands in a 1v1 PK: returns >0 if A wins, <0 if B wins, 0 if exact tie.
export function compareJinhua(rankA, rankB) {
  if (rankA.special235 && rankB.category === 5) return 1;
  if (rankB.special235 && rankA.category === 5) return -1;
  return rankA.score - rankB.score;
}

function clockwise(g, id) {
  const i = g.players.findIndex(p => p.id === id);
  return [...g.players.slice(i + 1), ...g.players.slice(0, i + 1)];
}

const livePlayers = g => g.players.filter(p => !p.folded);

function commit(g, p, amount) {
  const paid = Math.min(p.stack, Math.max(0, amount));
  p.stack -= paid;
  p.total += paid;
  g.pot += paid;
  if (p.stack === 0) p.allIn = true;
  return paid;
}

function facingAllInAmount(g, p) {
  const live = livePlayers(g);
  const actors = live.filter(q => !q.allIn);
  if (actors.length !== 1 || actors[0].id !== p.id) return 0;
  const maxOther = Math.max(0, ...live.filter(q => q.id !== p.id).map(q => q.total));
  return Math.max(0, maxOther - p.total);
}

function options(g, p) {
  const live = livePlayers(g);
  const needAllIn = facingAllInAmount(g, p);
  const facingAllIn = live.length >= 2 && live.filter(q => !q.allIn).length === 1 && needAllIn > 0;
  if (facingAllIn) {
    const callPay = Math.min(p.stack, needAllIn);
    return {
      canPeek: !p.seen,
      facingAllIn: true,
      unit: g.unit,
      callCost: needAllIn,
      callPay,
      callIsAllIn: callPay >= p.stack && p.stack > 0,
      raiseTiers: [],
      canCompare: false,
      compareCost: 0,
      targets: [],
      canAllIn: false,
    };
  }
  const mult = p.seen ? 2 : 1;
  const callCost = g.unit * mult;
  const callPay = Math.min(p.stack, callCost);
  const raiseTiers = UNIT_STEPS.filter(u => u > g.unit && u * mult <= p.stack).map(u => ({
    unit: u,
    cost: u * mult,
  }));
  const targets = live.filter(q => q.id !== p.id).map(q => q.id);
  const canCompare = targets.length > 0 && (g.round >= 2 || p.stack <= callCost);
  const compareCost = Math.min(p.stack, callCost * 2);
  const canAllIn = live.length === 2 && p.stack > 0;
  return {
    canPeek: !p.seen,
    facingAllIn: false,
    unit: g.unit,
    callCost,
    callPay,
    callIsAllIn: callPay >= p.stack && p.stack > 0,
    raiseTiers,
    canCompare,
    compareCost,
    targets,
    canAllIn,
  };
}

function nextTurn(g, afterId) {
  const live = livePlayers(g);
  if (live.length <= 1) return settle(g, live);
  const actors = live.filter(p => !p.allIn);
  if (!actors.length) return settle(g, live);

  if (actors.length === 1) {
    const solo = actors[0];
    if (facingAllInAmount(g, solo) > 0) {
      g.phase = 'play';
      g.turn = solo.id;
      return;
    }
    return settle(g, live);
  }

  const ordered = clockwise(g, afterId);
  const next = ordered.find(p => !p.folded && !p.allIn);
  if (!next) return settle(g, live);

  // Track orbit round: when every active non-all-in player has acted in this round
  if (g.turnCount >= actors.length) {
    g.round++;
    g.turnCount = 0;
    if (g.round > MAX_ROUNDS) {
      note(g, null, '已达 ' + MAX_ROUNDS + ' 轮封顶，全员开牌比大小');
      return settle(g, live);
    }
  }
  g.phase = 'play';
  g.turn = next.id;
}

function settle(g, live) {
  const showdown = live.length > 1;
  g.stage = showdown ? 'showdown' : 'end';
  g.phase = 'finished';
  g.pk = null;

  const ranks = new Map();
  for (const p of live) {
    if (showdown) {
      const r = rankJinhua(p.cards);
      p.handName = r.name;
      p.handCategory = r.category;
      p.handScore = r.score;
      p.special235 = r.special235;
      ranks.set(p, r);
    } else {
      ranks.set(p, { category: 0, score: 0, special235: false, name: '' });
    }
  }

  // Return uncalled excess above second-highest total contribution if showdown vs all-in
  const sorted = [...g.players].sort((a, b) => b.total - a.total);
  if (sorted.length >= 2) {
    const refund = sorted[0].total - sorted[1].total;
    if (refund > 0) {
      sorted[0].stack += refund;
      sorted[0].total -= refund;
      g.pot -= refund;
    }
  }

  const order = clockwise(g, g.dealer).filter(p => !p.folded);
  const levels = [...new Set(g.players.map(p => p.total))].sort((a, b) => a - b);
  const liveCap = Math.max(...live.map(p => p.total));
  let previous = 0;

  for (const level of levels) {
    const size = (level - previous) * g.players.filter(p => p.total >= level).length;
    previous = level;
    if (!size) continue;
    const eligible = order.filter(p => p.total >= Math.min(level, liveCap));
    if (!eligible.length) continue;

    // Determine best rank(s), respecting 235-beats-Trips when only Trips + 235 contest the top
    let bestScore = Math.max(...eligible.map(p => ranks.get(p).score));
    let winners = eligible.filter(p => ranks.get(p).score === bestScore);
    if (showdown) {
      const topCat = ranks.get(winners[0]).category;
      const killers = eligible.filter(p => ranks.get(p).special235);
      const hasMid = eligible.some(p => {
        const c = ranks.get(p).category;
        return c >= 1 && c <= 4;
      });
      if (topCat === 5 && killers.length && !hasMid) {
        winners = killers;
        for (const k of winners) k.handName = '235 绝杀豹子';
      }
    }

    winners.forEach((p, i) => {
      const share = Math.floor(size / winners.length) + (i < size % winners.length ? 1 : 0);
      p.win += share;
      p.stack += share;
    });
  }

  const winners = order.filter(p => p.win > 0);
  for (const p of winners) {
    note(g, p, (p.handName ? p.handName + '，' : '') + '赢得 ' + p.win);
  }
  finish(g, winners);
}

export function start(g, dealerId, stacks) {
  if (stacks !== undefined && (!stacks || typeof stacks !== 'object' || Array.isArray(stacks))) {
    throw new Error('起始筹码格式不正确');
  }
  const order = clockwise(g, dealerId);
  const deck = shuffle([...RANKS].flatMap(r => [...'shdc'].map(s => r + s)));
  Object.assign(g, {
    phase: 'play',
    stage: 'play',
    dealer: dealerId,
    round: 1,
    turnCount: 0,
    unit: ANTE,
    ante: ANTE,
    pot: 0,
    pk: null,
    fx: null,
    deck,
  });

  let chips = 0;
  for (const p of order) {
    if (stacks !== undefined && !Object.hasOwn(stacks, p.id)) throw new Error('参赛者缺少起始筹码');
    const stack = stacks === undefined ? 1000 : stacks[p.id];
    if (!Number.isSafeInteger(stack) || stack <= 0 || !Number.isSafeInteger(chips + stack)) {
      throw new Error('参赛者的起始筹码必须为正整数，且总额不能超出安全范围');
    }
    chips += stack;
    Object.assign(p, {
      startingStack: stack,
      stack,
      total: 0,
      folded: false,
      allIn: false,
      seen: false,
      cards: [deck.pop(), deck.pop(), deck.pop()],
      handName: '',
      handCategory: -1,
      handScore: 0,
      special235: false,
      win: 0,
      pkOut: false,
    });
    const paid = commit(g, p, ANTE);
    p.last = '底注 ' + paid;
  }

  note(g, null, '第 1 轮 · 每人下底注 ' + ANTE + '，可闷牌或看牌');
  const first = order.find(p => !p.allIn);
  if (!first || livePlayers(g).filter(p => !p.allIn).length <= 1) {
    return settle(g, livePlayers(g));
  }
  g.turn = first.id;
}

export function play(g, p, action, expired = false) {
  if (g.phase === 'pk') {
    if (!expired) throw new Error('正在比牌对决中');
    const pk = g.pk;
    g.pk = null;
    const live = livePlayers(g);
    if (live.length <= 1 || pk.showdownAfter) return settle(g, live);
    return nextTurn(g, pk.from);
  }

  if (action.seq !== undefined && action.seq !== g.seq) {
    throw new Error('牌局已经变化，请重新选择');
  }

  const opts = options(g, p);
  const type = expired ? 'fold' : action.type;
  g.fx = null;

  if (type === 'peek') {
    if (p.seen) throw new Error('你已经看过手牌了');
    p.seen = true;
    const r = rankJinhua(p.cards);
    p.handName = r.name;
    g.fx = { type: 'peek', uid: p.id };
    note(g, p, '看牌');
    return; // Peeking does not end your turn
  }

  if (type === 'fold') {
    p.folded = true;
    note(g, p, (expired ? '超时' : '') + '弃牌');
    g.turnCount++;
    return nextTurn(g, p.id);
  }

  if (type === 'call') {
    const paid = commit(g, p, opts.callCost);
    const label = opts.facingAllIn
      ? (p.allIn ? '全下接战 ' : '跟注接全下 ') + paid
      : (p.allIn ? '全下跟注 ' : (p.seen ? '跟注 ' : '闷跟 ')) + paid;
    note(g, p, label);
    g.fx = { type: p.allIn ? 'allin' : 'bet', uid: p.id, amount: paid };
    g.turnCount++;
    return nextTurn(g, p.id);
  }

  if (type === 'raise') {
    const unit = action.unit;
    const tier = opts.raiseTiers.find(t => t.unit === unit);
    if (!tier) throw new Error('请选择有效的加注档位');
    g.unit = tier.unit;
    const paid = commit(g, p, tier.cost);
    note(g, p, (p.seen ? '加注 ' : '闷加 ') + paid + '（单注 ' + g.unit + '）');
    g.fx = { type: p.allIn ? 'allin' : 'raise', uid: p.id, amount: paid, unit: g.unit };
    g.turnCount++;
    return nextTurn(g, p.id);
  }

  if (type === 'allin') {
    if (!opts.canAllIn) throw new Error('仅剩两位玩家时才可孤注一掷');
    const paid = commit(g, p, p.stack);
    g.fx = { type: 'allin', uid: p.id, amount: paid };
    note(g, p, '孤注一掷 · 全下 ' + paid + '！');
    g.turnCount++;
    return nextTurn(g, p.id);
  }

  if (type === 'compare') {
    if (!opts.canCompare) throw new Error('第 2 轮起才可以比牌');
    const targetId = opts.targets.length === 1 ? opts.targets[0] : action.target;
    if (!opts.targets.includes(targetId)) throw new Error('请选择有效的比牌对手');
    const target = g.players.find(q => q.id === targetId);
    const paid = commit(g, p, opts.compareCost);

    const rankA = rankJinhua(p.cards);
    const rankB = rankJinhua(target.cards);
    const cmp = compareJinhua(rankA, rankB);
    // Classic 炸金花 rule: challenger loses ties (must strictly beat defender)
    const challengerWins = cmp > 0;
    const winner = challengerWins ? p : target;
    const loser = challengerWins ? target : p;
    const killer235 = (challengerWins && rankA.special235 && rankB.category === 5) ||
      (!challengerWins && rankB.special235 && rankA.category === 5);

    loser.folded = true;
    loser.pkOut = true;

    const liveAfter = livePlayers(g);
    g.pk = {
      from: p.id,
      target: target.id,
      winner: winner.id,
      loser: loser.id,
      cost: paid,
      killer235,
      fromCards: [...p.cards],
      targetCards: [...target.cards],
      fromHand: killer235 && challengerWins ? '235 绝杀豹子' : rankA.name,
      targetHand: killer235 && !challengerWins ? '235 绝杀豹子' : rankB.name,
      showdownAfter: liveAfter.length <= 1,
    };
    g.fx = { type: 'pk', from: p.id, target: target.id, winner: winner.id, loser: loser.id, killer235 };
    note(g, p, '花 ' + paid + ' 发起比牌 · ' + (challengerWins ? '胜出' : '落败淘汰'));
    note(g, target, challengerWins ? '比牌落败淘汰' : '守擂比牌胜出');
    g.turnCount++;
    g.phase = 'pk';
    g.turn = null;
    return;
  }

  throw new Error('无效的炸金花操作');
}

export function leave(g, p) {
  if (!p.allIn) p.folded = true;
  note(g, p, p.allIn ? '全下后离席' : '离席');
  if (g.phase === 'pk') return;
  const live = livePlayers(g);
  if (live.length <= 1) return settle(g, live);
  if (g.turn === p.id) nextTurn(g, p.id);
}

export function view(g, uid) {
  const me = g.players.find(p => p.id === uid);
  const myTurn = !g.done && g.phase === 'play' && uid === g.turn && me && !me.folded;
  const isPkParty = g.pk && (uid === g.pk.from || uid === g.pk.target);
  return {
    phase: g.phase,
    stage: g.stage,
    round: g.round,
    maxRounds: MAX_ROUNDS,
    unit: g.unit,
    ante: g.ante,
    pot: g.pot,
    dealer: g.dealer,
    options: myTurn ? options(g, me) : null,
    fx: g.fx ? { ...g.fx } : null,
    pk: g.pk ? {
      from: g.pk.from,
      target: g.pk.target,
      winner: g.pk.winner,
      loser: g.pk.loser,
      cost: g.pk.cost,
      killer235: g.pk.killer235,
      // Only the two PK participants see the cards mid-hand; uninvolved seats see mystery clash
      fromCards: isPkParty || g.pk.showdownAfter ? [...g.pk.fromCards] : [],
      targetCards: isPkParty || g.pk.showdownAfter ? [...g.pk.targetCards] : [],
      fromHand: isPkParty || g.pk.showdownAfter ? g.pk.fromHand : '',
      targetHand: isPkParty || g.pk.showdownAfter ? g.pk.targetHand : '',
    } : null,
    players: g.players.map(p => {
      const { id, left, startingStack, stack, total, folded, allIn, seen, pkOut, win, last } = p;
      const showCards = (p === me && seen) || (g.stage === 'showdown' && !folded);
      const showRank = (p === me && seen) || (g.stage === 'showdown' && !folded);
      return {
        id, left, startingStack, stack, total, folded, allIn, seen, pkOut, win, last,
        handName: showRank ? p.handName : '',
        handCategory: g.stage === 'showdown' && !folded ? p.handCategory : -1,
        cards: showCards ? [...p.cards] : [],
      };
    }),
  };
}
