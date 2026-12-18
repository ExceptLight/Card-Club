import { randomInt } from 'node:crypto';
import * as poker from './poker.js';
import * as shift from './shift.js';
import * as bluff from './bluff.js';
import * as blast from './blast.js';
import * as bull from './bull.js';
import * as jinhua from './jinhua.js';

export function shuffle(cards) {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

export function note(game, player, text) {
  if (player) player.last = text;
  game.log.push({ id: player?.id ?? null, text });
  if (game.log.length > 24) game.log.shift();
}

export function finish(game, winners) {
  game.done = true;
  game.turn = null;
  game.winners = winners.map(p => p.id);
}

function engine(game) {
  if (game.type === 'poker') return poker;
  if (game.type === 'shift') return shift;
  if (game.type === 'bluff') return bluff;
  if (game.type === 'blast') return blast;
  if (game.type === 'bull') return bull;
  if (game.type === 'jinhua') return jinhua;
  throw new Error('游戏不存在');
}

export function canAct(game, uid) {
  if (!game || game.done || !uid) return false;
  if (game.type === 'bull' && game.phase === 'pick') {
    return Array.isArray(game.pendingPicks) && game.pendingPicks.includes(uid);
  }
  return game.turn === uid;
}

export function seatLimit(type) {
  return type === 'bluff' ? 4 : 8;
}

export function createGame(type, ids, dealerId, stacks, config) {
  const max = seatLimit(type);
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > max ||
      ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) {
    throw new Error('需要 2 至 ' + max + ' 位不同的玩家');
  }
  const game = {
    type, seq: 0, done: false, turn: null, winners: [], log: [],
    players: ids.map(id => ({ id, left: false, last: '' })),
  };
  engine(game).start(game, ids.includes(dealerId) ? dealerId : ids[randomInt(ids.length)], stacks, config);
  return game;
}

export function act(game, uid, action) {
  if (game.done) throw new Error('本局已经结束');
  if (!canAct(game, uid)) throw new Error('还没轮到你');
  if (!action || typeof action.type !== 'string') throw new Error('无效操作');
  const player = game.players.find(p => p.id === uid);
  engine(game).play(game, player, action);
  game.seq++;
}

export function leave(game, uid) {
  const player = game.players.find(p => p.id === uid);
  if (!player || player.left || game.done) return;
  player.left = true;
  engine(game).leave(game, player);
  game.seq++;
}

export function timeout(game) {
  if (game.done) return;
  const player = game.players.find(p => p.id === game.turn);
  engine(game).play(game, player, { type: 'timeout' }, true);
  game.seq++;
}

export function view(game, uid) {
  const { type, seq, done, turn, winners, log } = game;
  return {
    type, seq, done, turn, winners: [...winners], log: log.map(entry => ({ ...entry })),
    ...engine(game).view(game, uid),
  };
}
