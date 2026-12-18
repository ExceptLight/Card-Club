import { randomInt } from 'node:crypto'
import { id } from './auth.js'
import { canAct, view } from './games.js'

const BOT_NAMES = [
  '人机·橘猫', '人机·布偶', '人机·三花', '人机·缅因',
  '人机·奶牛', '人机·美短', '人机·暹罗', '人机·英短',
]
const SHIFT_COLORS = ['red', 'blue', 'green', 'yellow']

function pick(list) {
  return list[randomInt(list.length)]
}

export function createBot(room, users) {
  const usedNames = new Set()
  const usedAvatars = new Set()
  for (const uid of room.players) {
    const u = users.get(uid)
    if (!u) continue
    usedNames.add(u.name)
    usedAvatars.add(u.avatar)
  }
  for (const u of users.values()) {
    if (u.bot && u.ownerRoomId === room.id) usedNames.add(u.name)
  }

  let name = BOT_NAMES.find(n => !usedNames.has(n))
  if (!name) {
    let n = 1
    while (usedNames.has('人机·猫' + n)) n++
    name = '人机·猫' + n
  }

  const freeAvatars = [0, 1, 2, 3, 4, 5, 6, 7].filter(a => !usedAvatars.has(a))
  const avatar = freeAvatars.length ? pick(freeAvatars) : randomInt(8)

  return {
    id: 'bot_' + id(),
    name,
    avatar,
    bot: true,
    ownerRoomId: room.id,
    sockets: new Set(),
    roomId: null,
    leaveAt: null,
  }
}

function choosePokerAction(game, uid) {
  const v = view(game, uid)
  const opts = v.options
  if (!opts) return null

  const chooseRaiseAmount = () => {
    const { minRaise, maxRaise } = opts
    if (minRaise >= maxRaise) return maxRaise
    const bb = game.bigBlind || 20
    const candidates = [
      minRaise,
      Math.min(maxRaise, Math.max(minRaise, Math.round(game.pot / 2) + game.bet)),
      Math.min(maxRaise, Math.max(minRaise, game.pot + game.bet)),
      Math.min(maxRaise, minRaise + randomInt(Math.max(1, Math.min(maxRaise - minRaise + 1, bb * 4)))),
    ]
    if (randomInt(10) === 0) candidates.push(maxRaise)
    return pick(candidates)
  }

  if (opts.call === 0) {
    if (opts.canRaise && randomInt(100) < 35) {
      return { type: 'raise', amount: chooseRaiseAmount() }
    }
    return { type: 'check' }
  }

  const roll = randomInt(100)
  if (opts.canRaise) {
    if (roll < 25) return { type: 'fold' }
    if (roll < 75) return { type: 'call' }
    return { type: 'raise', amount: chooseRaiseAmount() }
  }
  return roll < 30 ? { type: 'fold' } : { type: 'call' }
}

function chooseShiftAction(game, uid) {
  const v = view(game, uid)
  if (!v.playable.length) return { type: 'draw' }
  const cardId = pick(v.playable)
  const card = v.hand.find(c => c.id === cardId)
  if (card?.color === 'wild') {
    return { type: 'play', card: cardId, color: pick(SHIFT_COLORS) }
  }
  return { type: 'play', card: cardId }
}

function chooseBluffAction(game, uid) {
  const v = view(game, uid)
  if (v.phase === 'trigger') return { type: 'pull', seq: game.seq }
  if (v.phase !== 'play' || !v.hand.length) return null
  if (v.mustChallenge) return { type: 'challenge', seq: game.seq }
  if (v.claim && randomInt(100) < 35) {
    return { type: 'challenge', seq: game.seq }
  }
  const maxCount = Math.min(3, v.hand.length)
  const count = 1 + randomInt(maxCount)
  const pool = v.hand.map(c => c.id)
  const cards = []
  for (let i = 0; i < count; i++) {
    const idx = randomInt(pool.length)
    cards.push(pool.splice(idx, 1)[0])
  }
  return { type: 'play', cards, seq: game.seq }
}

function chooseBlastAction(game, uid) {
  const v = view(game, uid)
  if (v.phase !== 'play') return null
  if (!v.playable.length) return { type: 'bust', seq: game.seq }
  const cardId = pick(v.playable)
  const card = v.hand.find(c => c.id === cardId)
  if (card?.rank === 'A') {
    const choices = []
    if (v.total + 1 <= (v.limit || 99)) choices.push(1)
    if (v.total + 11 <= (v.limit || 99)) choices.push(11)
    return { type: 'play', card: cardId, choice: pick(choices), seq: game.seq }
  }
  return { type: 'play', card: cardId, seq: game.seq }
}

function chooseBullAction(game, uid) {
  const v = view(game, uid)
  if (v.phase === 'pick') {
    if (!v.pendingPicks.includes(uid) || !v.hand.length) return null
    return { type: 'pick', card: pick(v.hand).id }
  }
  if (v.phase === 'choose' && game.turn === uid) {
    return { type: 'chooseRow', row: randomInt(4), seq: game.seq }
  }
  return null
}

function chooseJinhuaAction(game, uid) {
  const v = view(game, uid)
  const opts = v.options
  if (!opts) return null
  if (opts.canPeek && randomInt(100) < 42) {
    return { type: 'peek', seq: game.seq }
  }
  if (opts.facingAllIn) {
    return randomInt(100) < 55 ? { type: 'call', seq: game.seq } : { type: 'fold', seq: game.seq }
  }
  const roll = randomInt(100)
  if (roll < 18) return { type: 'fold', seq: game.seq }
  if (opts.canCompare && roll < 38) {
    return { type: 'compare', target: pick(opts.targets), seq: game.seq }
  }
  if (opts.raiseTiers.length && roll < 58) {
    return { type: 'raise', unit: pick(opts.raiseTiers).unit, seq: game.seq }
  }
  if (opts.canAllIn && roll < 63) {
    return { type: 'allin', seq: game.seq }
  }
  return { type: 'call', seq: game.seq }
}

export function chooseBotAction(game, uid) {
  if (!game || game.done || !canAct(game, uid)) return null
  if (game.type === 'poker') return choosePokerAction(game, uid)
  if (game.type === 'shift') return chooseShiftAction(game, uid)
  if (game.type === 'bluff') return chooseBluffAction(game, uid)
  if (game.type === 'blast') return chooseBlastAction(game, uid)
  if (game.type === 'bull') return chooseBullAction(game, uid)
  if (game.type === 'jinhua') return chooseJinhuaAction(game, uid)
  return null
}
