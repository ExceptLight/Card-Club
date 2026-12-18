import { randomBytes, randomInt } from 'node:crypto';
import { finish, note, shuffle } from './games.js';

const MARKS = ['moon', 'star', 'flame'];
const LABELS = { moon: '月亮', star: '星星', flame: '火焰', paw: '猫爪' };
const VALID_LIVES = new Set([2, 3, 5]);
const CHAMBERS = 6;
const lit = p => !p.left && p.lights > 0;
const holding = p => lit(p) && p.hand.length > 0;
const matches = (g, card) => card.mark === g.mark || card.mark === 'paw';
const mustChallenge = g => !!g.claim && g.players.filter(holding).length === 1;

function next(g, current, eligible) {
  const i = g.players.findIndex(p => p.id === current);
  return [...g.players.slice(i + 1), ...g.players.slice(0, i)].find(eligible);
}

function deal(g, first) {
  // Assign IDs after shuffling. They reveal no symbol and cannot be reused
  // for a different deal even if an old browser command arrives late.
  const prefix = randomBytes(8).toString('hex');
  const marks = MARKS.flatMap(mark => Array(7).fill(mark)).concat(Array(3).fill('paw'));
  const deck = shuffle(marks).map((mark, i) => ({ id: prefix + '-' + i, mark }));
  for (const p of g.players) {
    p.hand = lit(p) ? deck.splice(-5) : [];
    if (lit(p)) p.last = '';
  }
  g.round++;
  g.turn = first;
  g.phase = 'play';
  g.mark = MARKS[randomInt(MARKS.length)];
  g.claim = null;
  g.reveal = null;
  g.trigger = null;
  g.shot = null;
  note(g, null, '第 ' + g.round + ' 轮 · 桌标为' + LABELS[g.mark]);
}

export function start(g, first, _stacks, config = {}) {
  const mode = config?.mode === 'roulette' ? 'roulette' : 'fixed';
  const maxLights = mode === 'roulette' ? 1 : (VALID_LIVES.has(config?.lives) ? config.lives : 3);
  g.mode = mode;
  g.maxLights = maxLights;
  g.chambers = CHAMBERS;
  for (const p of g.players) {
    p.lights = maxLights;
    if (mode === 'roulette') {
      p.chambers = CHAMBERS;
      p.fired = 0;
      p.bulletSlot = randomInt(CHAMBERS);
    } else {
      p.chambers = 0;
      p.fired = 0;
    }
  }
  g.round = 0;
  deal(g, first);
}

function end(g) {
  const winners = g.players.filter(lit);
  if (!winners.length) note(g, null, '场上无人存活，本局流局');
  g.phase = 'finished';
  g.claim = null;
  g.trigger = null;
  for (const p of g.players) p.hand = [];
  finish(g, winners);
}

function challenge(g, p, expired) {
  if (!g.claim) throw new Error('还没有可以质疑的暗牌');
  const { uid, cards } = g.claim;
  const accused = g.players.find(q => q.id === uid);
  const lie = cards.some(c => !matches(g, c));
  const loser = lie ? accused : p;
  const winner = lie ? p : accused;
  note(g, p, (expired ? '超时自动质疑' : '质疑') + (lie ? '成功' : '失败'));
  note(g, null, '翻开 ' + cards.map(c => LABELS[c.mark]).join('、'));
  if (g.mode === 'roulette') {
    note(g, loser, '需扣动左轮扳机');
  } else {
    loser.lights--;
    if (!loser.lights) loser.hand = [];
    note(g, loser, loser.lights ? '熄灭一盏灯' : '灯火熄灭，出局');
  }
  g.reveal = { uid, challenger: p.id, cards, mark: g.mark, lie, loser: loser.id, winner: winner.id };
  g.claim = null;
  g.trigger = null;
  g.shot = null;
  g.phase = 'reveal';
  g.turn = null;
}

function pullTrigger(g, p, expired) {
  const chambersBefore = p.chambers;
  const firedIndex = p.fired;
  const hit = firedIndex === p.bulletSlot;
  p.fired++;
  p.chambers = Math.max(0, g.chambers - p.fired);
  if (hit) {
    p.lights = 0;
    p.hand = [];
    note(g, p, (expired ? '超时自动开枪：' : '扣动扳机：') + '砰！命中实弹，出局');
  } else {
    note(g, p, (expired ? '超时自动开枪：' : '扣动扳机：') + '咔哒，空枪生还（剩 ' + p.chambers + '/' + g.chambers + '）');
  }
  g.shot = {
    uid: p.id,
    winner: g.trigger.winner,
    hit,
    chambersBefore,
    chambersAfter: p.chambers,
    total: g.chambers,
    firedIndex,
    expired,
  };
  g.trigger = null;
  g.phase = 'shot';
  g.turn = null;
}

export function play(g, p, action, expired = false) {
  // During the public reveal there is no actor. Only the server's clock
  // can advance to the trigger stage, a new deal, or the final victory.
  if (g.phase === 'reveal') {
    if (!expired) throw new Error('正在亮牌');
    if (g.players.filter(lit).length <= 1) return end(g);
    const winner = g.players.find(q => q.id === g.reveal.winner);
    if (g.mode === 'roulette') {
      const loser = g.players.find(q => q.id === g.reveal.loser);
      if (loser && lit(loser)) {
        g.trigger = {
          uid: loser.id,
          winner: g.reveal.winner,
          chambers: loser.chambers,
          fired: loser.fired,
          total: g.chambers,
        };
        g.reveal = null;
        g.phase = 'trigger';
        g.turn = loser.id;
        return;
      }
    }
    return deal(g, lit(winner) ? winner.id : next(g, winner.id, lit).id);
  }
  if (g.phase === 'shot') {
    if (!expired) throw new Error('正在结算开枪结果');
    if (g.players.filter(lit).length <= 1) return end(g);
    const winner = g.players.find(q => q.id === g.shot.winner);
    return deal(g, lit(winner) ? winner.id : next(g, winner.id, lit).id);
  }
  if (action.seq !== undefined && action.seq !== g.seq) throw new Error('牌局已经变化，请重新选择');
  if (g.phase === 'trigger') {
    if (!expired && action.type !== 'pull') throw new Error('请扣动扳机');
    return pullTrigger(g, p, expired);
  }
  if (expired && g.claim) return challenge(g, p, true);
  if (action.type === 'challenge') return challenge(g, p, false);
  if (!expired && action.type !== 'play') throw new Error('请选择暗出或质疑');
  if (mustChallenge(g)) throw new Error('只有你还有手牌，必须质疑上家');

  const ids = expired ? [(p.hand.find(c => matches(g, c)) ?? p.hand[0]).id] : action.cards;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3 || new Set(ids).size !== ids.length) {
    throw new Error('请选择 1 至 3 张不同的牌');
  }
  const cards = p.hand.filter(c => ids.includes(c.id));
  if (cards.length !== ids.length) throw new Error('只能选择自己的手牌');
  p.hand = p.hand.filter(c => !ids.includes(c.id));
  // Covering the previous claim permanently removes it from challenge.
  g.claim = { uid: p.id, cards };
  g.turn = next(g, p.id, holding).id;
  note(g, p, (expired ? '超时暗出 ' : '暗出 ') + cards.length + ' 张' + LABELS[g.mark]);
}

export function leave(g, p) {
  p.hand = [];
  note(g, p, '离席');
  if (g.phase === 'reveal' || g.phase === 'shot') return; // Resolve against remaining seats after animation.
  if (g.players.filter(lit).length <= 1) return end(g);
  if (g.phase === 'trigger') {
    if (g.trigger?.uid === p.id) {
      const winner = g.players.find(q => q.id === g.trigger.winner);
      g.trigger = null;
      return deal(g, lit(winner) ? winner.id : next(g, winner.id, lit).id);
    }
    return;
  }
  if (g.claim?.uid === p.id) {
    g.claim = null;
    note(g, null, '上家离席，本批暗牌作废');
  }
  const holders = g.players.filter(holding);
  // The departing seat might have been the only possible challenger, or
  // the only claimant. A player cannot challenge their own cards.
  if (!holders.length || (holders.length === 1 && (!g.claim || g.claim.uid === holders[0].id))) {
    note(g, null, '无人可以接牌，重新发牌');
    return deal(g, next(g, p.id, lit).id);
  }
  if (g.turn === p.id) g.turn = next(g, p.id, holding).id;
}

export function view(g, uid) {
  const me = g.players.find(p => p.id === uid && lit(p));
  return {
    mode: g.mode || 'fixed',
    maxLights: g.maxLights || 3,
    chambers: g.chambers || CHAMBERS,
    phase: g.phase, round: g.round, mark: g.mark,
    players: g.players.map(({ id, left, last, hand, lights, chambers, fired }) => ({
      id, left, last, count: hand.length, lights,
      chambers: chambers ?? 0, fired: fired ?? 0,
    })),
    hand: me ? me.hand.map(c => ({ ...c })) : [],
    claim: g.claim && { uid: g.claim.uid, count: g.claim.cards.length },
    mustChallenge: mustChallenge(g),
    reveal: g.reveal && { ...g.reveal, cards: g.reveal.cards.map(c => ({ ...c })) },
    trigger: g.trigger && { ...g.trigger },
    shot: g.shot && { ...g.shot },
  };
}
