import { randomInt } from 'node:crypto'
import { act, canAct, createGame, leave, timeout, view, seatLimit } from './games.js'
import { ClientError, clean, id, makeLimiter, requireThat } from './auth.js'
import { PokerLedger } from './ledger.js'
import { capture, restore } from './continuity.js'
import { chooseBotAction, createBot } from './bots.js'

const knowsBluff = socket => socket.handshake.auth?.bluff === 1
const knowsBlast = socket => socket.handshake.auth?.blast === 1
const knowsBull = socket => socket.handshake.auth?.bull === 1
const knowsJinhua = socket => socket.handshake.auth?.jinhua === 1
const canSeeRoomType = (socket, type) =>
  (type !== 'bluff' || knowsBluff(socket)) &&
  (type !== 'blast' || knowsBlast(socket)) &&
  (type !== 'bull' || knowsBull(socket)) &&
  (type !== 'jinhua' || knowsJinhua(socket))
const lowStack = 200
const throwEmojis = new Set(['🪨', '💩', '🌹', '❤️'])
const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const status = room => !room.game ? 'waiting' : room.game.done ? 'finished' : 'playing'
const online = user => (user.bot ? !!user.roomId : user.sockets.size > 0)
const members = room => [...room.players, ...room.watchers]
const normalizeBluffConfig = cfg => ({
  mode: cfg?.mode === 'roulette' ? 'roulette' : 'fixed',
  lives: [2, 3, 5].includes(cfg?.lives) ? cfg.lives : 3,
})
const normalizeBlastConfig = cfg => ({
  lives: [2, 3, 5].includes(cfg?.lives) ? cfg.lives : 3,
})
const normalizePokerConfig = cfg => ({
  stack: [1000, 2000, 3000].includes(cfg?.stack) ? cfg.stack : 1000,
})
const normalizeBullConfig = cfg => ({
  target: [33, 66, 99].includes(cfg?.target) ? cfg.target : 66,
})
const publicRoom = room => ({
  id: room.id, name: room.name, type: room.type, host: room.host,
  players: [...room.players], watchers: [...room.watchers],
  status: status(room), max: seatLimit(room.type), deadline: room.deadline, spectatorThrows: true,
  ...(room.config ? { config: { ...room.config } } : {})
})

export function createPlatform(io, auth, { turnMs, graceMs, inviteMs, loanMs, pulseMs, revealMs, botDelayMs }) {
  const users = new Map()
  const rooms = new Map()
  const invitations = new Map()
  const lobbyChat = []
  const limit = makeLimiter()
  const botLoanTimers = new Map()
  let stopping = false

  const isBot = uid => !!users.get(uid)?.bot
  function nextBotDelay() {
    if (typeof botDelayMs === 'number') return Math.max(0, botDelayMs)
    const min = botDelayMs?.min ?? 650
    const max = botDelayMs?.max ?? 1350
    return min >= max ? Math.max(0, min) : min + randomInt(max - min + 1)
  }

  function register(user) {
    users.set(user.id, { ...user, sockets: new Set(), roomId: null, leaveAt: null })
    if (!stopping && io.engine.clientsCount) publish()
  }
  for (const user of auth.users) register(user)
  const state = { users, rooms, invitations, lobbyChat }
  restore(auth.handoff.load(), state, graceMs)

  function nextBotActor(game) {
    if (!game || game.done) return null
    if (game.type === 'bull' && game.phase === 'pick') {
      return game.pendingPicks?.find(isBot) ?? null
    }
    return game.turn && isBot(game.turn) ? game.turn : null
  }

  function scheduleBotTurn(room) {
    const { game } = room
    if (!nextBotActor(game)) {
      room.botActAt = null
      return
    }
    const now = Date.now()
    const target = now + nextBotDelay()
    room.botActAt = room.deadline ? Math.min(target, Math.max(now, room.deadline - 150)) : target
  }

  for (const room of rooms.values()) {
    if (room.game && !room.game.done && nextBotActor(room.game) && !room.botActAt) {
      scheduleBotTurn(room)
    }
    if (room.ledger?.requests.size) {
      for (const r of room.ledger.requests.values()) {
        if (isBot(r.lender)) botLoanTimers.set(r.id, Date.now() + nextBotDelay())
      }
    }
  }

  function setDeadline(room, keepIfSamePick = false) {
    const { game } = room
    if (keepIfSamePick && game.type === 'bull' && game.phase === 'pick' && room.deadline && room.deadline > Date.now()) {
      scheduleBotTurn(room)
      return
    }
    let duration = turnMs
    if (game.type === 'bluff') {
      if (game.phase === 'reveal') duration = game.mode === 'roulette' ? Math.min(2400, revealMs) : revealMs
      else if (game.phase === 'shot') duration = Math.min(2600, revealMs)
      else if (game.phase === 'trigger') duration = Math.min(15_000, turnMs)
      else duration = Math.min(30_000, turnMs)
    } else if (game.type === 'blast') {
      if (game.phase === 'bust') duration = Math.min(2800, revealMs)
      else duration = Math.min(30_000, turnMs)
    } else if (game.type === 'bull') {
      if (game.phase === 'resolve') duration = Math.min(850, revealMs)
      else if (game.phase === 'eat') duration = Math.min(2200, revealMs)
      else if (game.phase === 'choose') duration = Math.min(18_000, turnMs)
      else duration = Math.min(25_000, turnMs)
    } else if (game.type === 'jinhua') {
      if (game.phase === 'pk') duration = Math.min(2400, revealMs)
      else duration = Math.min(30_000, turnMs)
    }
    room.deadline = game.done ? null : Date.now() + duration
    scheduleBotTurn(room)
  }

  function profile(uid) {
    const user = users.get(uid)
    return {
      id: uid, name: user.name, avatar: user.avatar, online: online(user), roomId: user.roomId,
      ...(user.bot ? { bot: true } : {})
    }
  }

  function emit(uid, event, data) {
    const user = users.get(uid)
    if (!user || user.bot) return
    const rType = rooms.get(data?.roomId)?.type
    for (const socket of user.sockets) {
      if (!rType || canSeeRoomType(socket, rType)) socket.emit(event, data)
    }
  }

  function atTable(room, uid) {
    const localRoom = room ? publicRoom(room) : null
    // A player who left and returned as a spectator may still be present
    // in the engine's hand history. Only seated users get private views.
    const seat = room?.players.includes(uid) ? uid : null
    const game = room?.game ? view(room.game, seat) : null
    if (room?.ledger) {
      localRoom.ledger = room.ledger.view(seat)
      localRoom.ready = room.ready ?? null
      // Keep the final cards and action history while displaying any new balances.
      if (game?.done) for (const p of game.players) p.stack = localRoom.ledger.stacks[p.id]
    }
    return { room: localRoom, game, now: Date.now() }
  }

  function publishTable(room) {
    for (const uid of members(room)) {
      const user = users.get(uid)
      if (!user || user.bot || !user.sockets.size) continue
      const data = atTable(room, uid)
      for (const socket of user.sockets) {
        if (canSeeRoomType(socket, room.type)) socket.emit('table', data)
      }
    }
  }

  function notifyLoan(r, message) {
    emit(r.borrower, 'notice', `向${users.get(r.lender).name}借 ${r.amount} 筹码${message}`)
    emit(r.lender, 'notice', `借给${users.get(r.borrower).name} ${r.amount} 筹码${message}`)
  }

  function pruneLoans(room, now) {
    if (!room.ledger?.requests.size) return false
    const { requests } = room.ledger
    const before = requests.size
    for (const r of requests.values()) {
      let reason
      if (r.expiresAt <= now) reason = '的申请超时，已自动拒绝'
      else if (!room.players.includes(r.lender) || !room.players.includes(r.borrower)) reason = '的申请已取消（玩家离席）'
      else if (status(room) !== 'playing' && room.ledger.available(r.lender) < r.amount) reason = '的申请已取消（出借人筹码不足）'
      if (!reason) continue
      requests.delete(r.id)
      botLoanTimers.delete(r.id)
      notifyLoan(r, reason)
    }
    return before !== requests.size
  }

  function processBotLoans(room, now) {
    if (!room.ledger?.requests.size) return false
    let changed = false
    for (const r of [...room.ledger.requests.values()]) {
      if (!isBot(r.lender)) continue
      const replyAt = botLoanTimers.get(r.id)
      if (replyAt === undefined) {
        botLoanTimers.set(r.id, now + nextBotDelay())
        continue
      }
      if (replyAt > now) continue
      botLoanTimers.delete(r.id)
      const playing = status(room) === 'playing'
      const accept = room.ledger.available(r.lender) >= r.amount
      const replied = room.ledger.reply(r.lender, r.id, accept, playing)
      if (accept) notifyLoan(replied, playing ? '，已同意，待本手结算' : '，已完成转账')
      else emit(replied.borrower, 'notice', `${users.get(r.lender).name} 婉拒借出 ${replied.amount} 筹码`)
      updateReady(room)
      changed = true
    }
    if (changed && room.ready) {
      tryDeal(room)
      return false
    }
    return changed
  }

  function cleanupRoomBots(room, forceAll = false) {
    for (const [bid, u] of users) {
      if (!u.bot || u.ownerRoomId !== room.id) continue
      if (forceAll) {
        users.delete(bid)
        continue
      }
      if (u.roomId) continue
      const inGame = room.game && (
        room.game.players.some(p => p.id === bid) ||
        room.game.winners.includes(bid) ||
        room.game.log.some(l => l.id === bid)
      )
      const inLedger = room.ledger && (
        room.ledger.debts.some(d => d.borrower === bid || d.lender === bid) ||
        room.ledger.scheduled.some(r => r.borrower === bid || r.lender === bid)
      )
      const inChat = room.chat.some(m => m.uid === bid)
      if (!inGame && !inLedger && !inChat) users.delete(bid)
    }
  }

  function syncChips(room) {
    if (!room.ledger) return
    room.ledger.sync(room.game)
    if (room.game.done) {
      room.ledger.settleScheduled((r, funded) => {
        notifyLoan(r, funded ? '，已完成转账' : '未成功（结算后出借人筹码不足）')
      })
      pruneLoans(room, Date.now())
    }
  }

  // The engine projects a different view per player. Never send a raw game
  // object to the lobby or trust a client-supplied seat or sender.
  function snapshot(uid, usersList, roomList) {
    const user = users.get(uid)
    if (!user || user.bot || !online(user)) return
    const me = profile(uid)
    const room = rooms.get(me.roomId)
    const invites = []
    for (const i of invitations.values()) {
      if (i.to === uid && i.expiresAt > Date.now()) {
        invites.push({ id: i.id, from: i.from, roomId: i.roomId, expiresAt: i.expiresAt })
      }
    }
    const data = {
      // Remarks belong only to the authenticated viewer, never to the shared user list.
      remarks: auth.remarks(uid),
      me, users: usersList ?? [...users.keys()].map(profile),
      rooms: roomList ?? [...rooms.values()].map(publicRoom),
      ...atTable(room, uid), lobbyChat, roomChat: room?.chat ?? [], invites,
      bluff: true, blast: true, bull: true, jinhua: true
    }
    // Older tabs dereference games[room.type] in the lobby. Version by socket,
    // not account, since the same user can have two tabs open.
    const filteredCache = new Map()
    for (const socket of users.get(uid).sockets) {
      const kb = knowsBluff(socket), k9 = knowsBlast(socket), ku = knowsBull(socket), kj = knowsJinhua(socket)
      if (kb && k9 && ku && kj) socket.emit('state', data)
      else {
        const key = (kb ? '1' : '0') + (k9 ? '1' : '0') + (ku ? '1' : '0') + (kj ? '1' : '0')
        let legacy = filteredCache.get(key)
        if (!legacy) {
          const visibleType = type => (type !== 'bluff' || kb) && (type !== 'blast' || k9) && (type !== 'bull' || ku) && (type !== 'jinhua' || kj)
          const visible = id => !id || visibleType(rooms.get(id)?.type)
          legacy = {
            ...data,
            rooms: data.rooms.filter(r => visibleType(r.type)),
            invites: invites.filter(i => visible(i.roomId)),
            users: data.users.map(u => visible(u.roomId) ? u : { ...u, roomId: null }),
            ...(room && !visibleType(room.type) ? { me: { ...me, roomId: null }, room: null, game: null, roomChat: [] } : {})
          }
          filteredCache.set(key, legacy)
        }
        socket.emit('state', legacy)
      }
    }
  }

  function publish() {
    const usersList = [...users.keys()].map(profile)
    const roomList = [...rooms.values()].map(publicRoom)
    for (const uid of users.keys()) snapshot(uid, usersList, roomList)
  }

  function pruneInvites(room) {
    for (const i of invitations.values()) {
      if (i.roomId === room.id &&
        (!room.players.includes(i.from) || room.players.length >= seatLimit(room.type) || status(room) === 'playing')) {
        invitations.delete(i.id)
      }
    }
  }

  function cancelReady(room, reason = '座位变动，已取消本次开局') {
    if (!room.ready) return
    room.ready = null
    for (const uid of room.players) emit(uid, 'notice', reason)
  }

  // A player who tops up while deciding still gets to choose. A transfer can
  // also put another player below 200, or invalidate a choice to play with 0.
  function updateReady(room) {
    if (!room.ready) return
    const { required, answers } = room.ready
    for (const uid of room.players) {
      const stack = room.ledger.stacks[uid]
      if (stack < lowStack && !required.includes(uid)) required.push(uid)
      if (!stack && answers[uid] === true) delete answers[uid]
      if (isBot(uid) && required.includes(uid)) answers[uid] = stack > 0
    }
  }

  function deal(room, playing) {
    const dealer = room.players.indexOf(room.game?.dealer)
    const next = dealer < 0 ? undefined : [...room.players.slice(dealer + 1), ...room.players.slice(0, dealer + 1)]
      .find(p => playing.includes(p))
    room.game = createGame(room.type, [...playing], next, room.ledger?.stacks, room.config)
    room.ready = null
    cleanupRoomBots(room, false)
    syncChips(room)
    setDeadline(room)
    pruneInvites(room)
    publish()
  }

  function tryDeal(room) {
    const { required, answers } = room.ready
    if (required.some(p => !Object.hasOwn(answers, p))) return publishTable(room)
    const playing = room.players.filter(p => answers[p] !== false && room.ledger.stacks[p] > 0)
    if (playing.length < 2) cancelReady(room, '参与者不足 2 人，已取消本次开局')
    else if (playing.some(p => !online(users.get(p)))) cancelReady(room, '有玩家正在重连，请稍后重新开局')
    else return deal(room, playing)
    publishTable(room)
  }

  function takeSeat(user, room) {
    requireThat(status(room) !== 'playing', '对局进行中，请稍后加入')
    requireThat(room.players.length < seatLimit(room.type), '房间已满')
    cancelReady(room)
    room.watchers = room.watchers.filter(uid => uid !== user.id)
    room.players.push(user.id)
    room.ledger?.seat(user.id)
    pruneInvites(room)
  }

  function enter(user, room, watch = false) {
    requireThat(room, '房间已解散')
    requireThat(!user.roomId, '请先退出当前房间')
    if (watch) room.watchers.push(user.id)
    else takeSeat(user, room)
    user.roomId = room.id
    for (const i of invitations.values()) if (i.to === user.id) invitations.delete(i.id)
    publish()
  }

  function exit(user, room) {
    user.roomId = null
    user.leaveAt = null
    if (room.watchers.includes(user.id)) {
      room.watchers = room.watchers.filter(uid => uid !== user.id)
      return publish()
    }
    room.players = room.players.filter(uid => uid !== user.id)
    cancelReady(room)
    if (room.ledger) {
      room.ledger.scheduled = room.ledger.scheduled.filter(r => {
        if (r.borrower !== user.id && r.lender !== user.id) return true
        notifyLoan(r, '已取消（玩家离席）')
        return false
      })
    }
    if (status(room) === 'playing' && room.game.players.some(p => p.id === user.id)) {
      const turn = room.game.turn
      const wasClaimant = room.game.claim?.uid === user.id
      const round = room.game.round
      const phase = room.game.phase
      const pendingLen = room.game.pendingPicks?.length ?? 0
      leave(room.game, user.id)
      syncChips(room)
      const sameBullPick = room.game.type === 'bull' && phase === 'pick' && room.game.phase === 'pick'
      if (room.game.done || turn !== room.game.turn || wasClaimant || round !== room.game.round || phase !== room.game.phase || pendingLen !== (room.game.pendingPicks?.length ?? 0)) {
        setDeadline(room, sameBullPick)
      }
    }
    pruneLoans(room, Date.now())
    const hasHumanPlayer = room.players.some(pid => !isBot(pid))
    if (!room.players.length || !hasHumanPlayer) {
      for (const pid of room.players) {
        const bot = users.get(pid)
        if (bot) {
          bot.roomId = null
          bot.leaveAt = null
        }
      }
      room.players = []
      room.botActAt = null
      rooms.delete(room.id)
      cleanupRoomBots(room, true)
      for (const uid of room.watchers) {
        const watcher = users.get(uid)
        watcher.roomId = null
        watcher.leaveAt = null
        emit(uid, 'notice', '最后一位玩家已离桌，观战结束')
      }
    } else if (room.host === user.id) {
      room.host = room.players.find(uid => !isBot(uid) && online(users.get(uid)))
        ?? room.players.find(uid => !isBot(uid))
        ?? room.players[0]
    }
    if (user.bot && rooms.has(room.id)) cleanupRoomBots(room, false)
    pruneInvites(room)
    publish()
  }

  function advance(room, keepIfSamePick = false) {
    syncChips(room)
    if (room.game.done) {
      room.deadline = null
      room.botActAt = null
      publish()
    } else {
      setDeadline(room, keepIfSamePick)
      publishTable(room)
    }
  }

  function runBotTurn(room) {
    room.botActAt = null
    if (status(room) !== 'playing') return
    const uid = nextBotActor(room.game)
    if (!uid) return
    const action = chooseBotAction(room.game, uid)
    if (!action) return
    const wasBullPick = room.game.type === 'bull' && room.game.phase === 'pick'
    try {
      act(room.game, uid, action)
      advance(room, wasBullPick && room.game.phase === 'pick')
    } catch (error) {
      console.error('Bot action failed:', room.type, action, error)
      timeout(room.game)
      advance(room)
    }
  }

  function play(room, uid, action) {
    requireThat(status(room) === 'playing', '当前没有进行中的牌局')
    requireThat(canAct(room.game, uid), '还没轮到你')
    if (Date.now() >= room.deadline) {
      timeout(room.game)
      advance(room)
      throw new ClientError('本回合已超时')
    }
    const wasBullPick = room.game.type === 'bull' && room.game.phase === 'pick'
    try {
      act(room.game, uid, action)
    } catch (error) {
      if (error.constructor === Error) throw new ClientError(error.message)
      throw error
    }
    advance(room, wasBullPick && room.game.phase === 'pick')
  }

  function tick() {
    const now = Date.now()
    const expired = new Set()
    for (const invitation of invitations.values()) {
      if (invitation.expiresAt <= now) {
        invitations.delete(invitation.id)
        expired.add(invitation.to)
      }
    }
    for (const uid of expired) snapshot(uid)
    for (const user of [...users.values()]) {
      if (user.bot) continue
      for (const socket of user.sockets) {
        if (socket.data.session.expires <= now) socket.disconnect(true)
      }
      if (user.leaveAt && user.leaveAt <= now) exit(user, rooms.get(user.roomId))
    }
    for (const room of [...rooms.values()]) {
      if (pruneLoans(room, now)) publishTable(room)
      if (processBotLoans(room, now)) publishTable(room)
      if (room.deadline && room.deadline <= now) {
        timeout(room.game)
        advance(room)
      } else if (room.botActAt && room.botActAt <= now) {
        runBotTurn(room)
      }
    }
  }

  let clock

  io.use((socket, next) => {
    if (stopping) return next(new Error('UPDATING'))
    const session = auth.session(socket.request)
    if (!session || !users.has(session.uid)) return next(new Error('UNAUTHORIZED'))
    socket.data.session = session
    next()
  })

  io.on('connection', socket => {
    const { uid } = socket.data.session
    const user = users.get(uid)
    user.sockets.add(socket)
    user.leaveAt = null
    if (user.sockets.size === 1) publish()
    else snapshot(uid)
    // An old tab may reconnect after deployment without downloading the new UI.
    if (!socket.handshake.auth?.stacking) {
      socket.emit('notice', '牌社已更新，请刷新页面后继续')
    }

    socket.on('disconnect', () => {
      user.sockets.delete(socket)
      if (stopping || online(user)) return
      if (user.roomId) user.leaveAt = Date.now() + graceMs
      publish()
    })

    function bind(event, handler) {
      socket.on(event, (body, ack) => {
        if (typeof body === 'function') { ack = body; body = {} }
        const reply = typeof ack === 'function' ? ack : () => {}
        if (stopping) return reply({ ok: false, error: '牌桌正在重连，请稍后重试' })
        try {
          limit('all:' + uid, 40, 5000)
          requireThat(socket.connected && Date.now() < socket.data.session.expires, '请重新登录')
          requireThat(body && typeof body === 'object' && !Array.isArray(body), '请求格式错误')
          const room = rooms.get(user.roomId)
          const targetId = event === 'respond' ? invitations.get(body.id)?.roomId : body.roomId
          if (!knowsBluff(socket)) {
            requireThat(room?.type !== 'bluff' && rooms.get(targetId)?.type !== 'bluff' &&
              !(event === 'create' && body.type === 'bluff'), '请刷新页面后进入夜猫酒馆')
          }
          if (!knowsBlast(socket)) {
            requireThat(room?.type !== 'blast' && rooms.get(targetId)?.type !== 'blast' &&
              !(event === 'create' && body.type === 'blast'), '请刷新页面后进入爆点 99')
          }
          if (!knowsBull(socket)) {
            requireThat(room?.type !== 'bull' && rooms.get(targetId)?.type !== 'bull' &&
              !(event === 'create' && body.type === 'bull'), '请刷新页面后进入牛头王')
          }
          if (!knowsJinhua(socket)) {
            requireThat(room?.type !== 'jinhua' && rooms.get(targetId)?.type !== 'jinhua' &&
              !(event === 'create' && body.type === 'jinhua'), '请刷新页面后进入炸金花')
          }
          if (room?.watchers.includes(uid)) {
            requireThat(['chat', 'throwEmoji', 'leave', 'takeSeat', 'respond', 'setRemark', 'updateProfile'].includes(event), '观战中，请先入座')
          }
          if (['leave', 'start', 'action', 'react', 'invite', 'throwEmoji', 'readyReply', 'cancelReady', 'addBot', 'removeBot', 'setConfig'].includes(event)) {
            requireThat(room, '请先加入房间')
          }
          handler(body, room)
          reply({ ok: true })
        } catch (error) {
          if (!(error instanceof ClientError)) console.error('Socket event failed:', event, error)
          reply({ ok: false, error: error instanceof ClientError ? error.message : '操作失败，请稍后重试' })
        }
      })
    }

    bind('updateProfile', ({ name, avatar }) => {
      limit('profile:' + uid, 8, 30_000)
      Object.assign(user, auth.updateProfile(uid, name, avatar))
      publish()
    })

    bind('setRemark', ({ target, remark }) => {
      limit('remarks:' + uid, 30, 30_000)
      requireThat(users.has(target) && !isBot(target) && target !== uid, '请为其他牌友设置备注')
      auth.setRemark(uid, target, remark)
      snapshot(uid)
    })

    bind('create', ({ name, type, bluffMode, bluffLives, blastLives, pokerStack, bullTarget }) => {
      requireThat(!user.roomId, '请先退出当前房间')
      requireThat(['poker', 'shift', 'bluff', 'blast', 'bull', 'jinhua'].includes(type), '未知游戏')
      requireThat(name == null || typeof name === 'string', '房间名格式不正确')
      if (type === 'poker' || type === 'jinhua') {
        requireThat(pokerStack == null || [1000, 2000, 3000].includes(pokerStack), '初始资金仅支持 1000、2000 或 3000')
      }
      if (type === 'bluff') {
        requireThat(bluffMode == null || bluffMode === 'fixed' || bluffMode === 'roulette', '请选择有效的夜猫酒馆模式')
        requireThat(bluffLives == null || [2, 3, 5].includes(bluffLives), '生命值仅支持 2、3 或 5 血')
      }
      if (type === 'blast') {
        requireThat(blastLives == null || [2, 3, 5].includes(blastLives), '生命值仅支持 2、3 或 5 血')
      }
      if (type === 'bull') {
        requireThat(bullTarget == null || [33, 66, 99].includes(bullTarget), '牛头上限仅支持 33、66 或 99')
      }
      const title = name?.trim() ? clean(name, 20, '房间名') : user.name + '的牌桌'
      let roomId
      do { roomId = String(randomInt(100000, 1000000)) } while (rooms.has(roomId))
      const room = { id: roomId, name: title, type, host: uid, players: [], watchers: [], game: null, deadline: null, botActAt: null, chat: [] }
      if (type === 'poker' || type === 'jinhua') {
        room.config = normalizePokerConfig({ stack: pokerStack })
        room.ledger = new PokerLedger(room.config.stack)
      }
      if (type === 'bluff') room.config = normalizeBluffConfig({ mode: bluffMode, lives: bluffLives })
      if (type === 'blast') room.config = normalizeBlastConfig({ lives: blastLives })
      if (type === 'bull') room.config = normalizeBullConfig({ target: bullTarget })
      rooms.set(roomId, room)
      enter(user, room)
    })

    bind('setConfig', ({ mode, lives, stack, target }, room) => {
      requireThat(room.host === uid, '只有房主可以修改规则')
      requireThat(['poker', 'jinhua', 'bluff', 'blast', 'bull'].includes(room.type), '当前游戏不支持切换模式')
      requireThat(status(room) !== 'playing', '对局进行中，请在本局结束后修改')
      if (room.type === 'poker' || room.type === 'jinhua') {
        requireThat(!room.game, '首手开局后无法再修改初始资金')
        requireThat(!room.ledger.debts.length && !room.ledger.requests.size && !room.ledger.scheduled.length, '存在借还记录时无法修改初始资金')
        requireThat([1000, 2000, 3000].includes(stack), '初始资金仅支持 1000、2000 或 3000')
        room.config = normalizePokerConfig({ stack })
        room.ledger.setStartingStack(room.config.stack)
        return publish()
      }
      if (room.type === 'blast') {
        requireThat([2, 3, 5].includes(lives), '生命值仅支持 2、3 或 5 血')
        room.config = normalizeBlastConfig({ lives })
        return publish()
      }
      if (room.type === 'bull') {
        requireThat([33, 66, 99].includes(target), '牛头上限仅支持 33、66 或 99')
        room.config = normalizeBullConfig({ target })
        return publish()
      }
      requireThat(mode === 'fixed' || mode === 'roulette', '请选择有效的游戏模式')
      if (mode === 'fixed') {
        requireThat(lives == null || [2, 3, 5].includes(lives), '生命值仅支持 2、3 或 5 血')
      }
      room.config = normalizeBluffConfig({ mode, lives: lives ?? room.config?.lives })
      publish()
    })

    bind('join', ({ roomId }) => enter(user, rooms.get(roomId)))
    bind('watch', ({ roomId }) => enter(user, rooms.get(roomId), true))
    bind('takeSeat', (_, room) => {
      requireThat(room?.watchers.includes(uid), '请先进入观战')
      takeSeat(user, room)
      publish()
    })
    bind('leave', (_, room) => exit(user, room))

    bind('addBot', (_, room) => {
      requireThat(room.host === uid, '只有房主可以添加人机')
      requireThat(status(room) !== 'playing', '对局进行中，请稍后添加人机')
      requireThat(room.players.length < seatLimit(room.type), '房间已满')
      const bot = createBot(room, users)
      users.set(bot.id, bot)
      try {
        takeSeat(bot, room)
      } catch (error) {
        users.delete(bot.id)
        throw error
      }
      bot.roomId = room.id
      publish()
    })

    bind('removeBot', ({ uid: target } = {}, room) => {
      requireThat(room.host === uid, '只有房主可以移除人机')
      requireThat(status(room) !== 'playing', '对局进行中，无法移除人机')
      let botId = target
      if (botId !== undefined) {
        requireThat(typeof botId === 'string' && room.players.includes(botId) && isBot(botId), '该座位不是人机')
      } else {
        botId = [...room.players].reverse().find(isBot)
        requireThat(botId, '当前房间没有人机')
      }
      exit(users.get(botId), room)
    })

    bind('start', (_, room) => {
      requireThat(room.host === uid, '只有房主可以开局')
      requireThat(status(room) !== 'playing', '当前牌局尚未结束')
      requireThat(!room.ready, '正在等待玩家确认下一手')
      requireThat(room.players.length >= 2, '最少需要 2 人才能开局')
      requireThat(room.players.every(p => online(users.get(p))), '有玩家正在重连，请稍候')
      if (room.ledger) {
        room.ready = { id: id(), required: [], answers: {} }
        updateReady(room)
        tryDeal(room)
      } else deal(room, room.players)
    })

    bind('readyReply', ({ id, play }, room) => {
      const ready = room.ready
      requireThat(ready && ready.id === id, '开局确认已失效')
      requireThat(ready.required.includes(uid) && !Object.hasOwn(ready.answers, uid), '无需再次确认')
      requireThat(typeof play === 'boolean', '请选择是否参与下一手')
      requireThat(!play || room.ledger.stacks[uid] > 0, '没有筹码，请先借筹码或选择旁观')
      ready.answers[uid] = play
      tryDeal(room)
    })

    bind('cancelReady', ({ id }, room) => {
      requireThat(room.host === uid, '只有房主可以取消开局')
      requireThat(room.ready && room.ready.id === id, '开局确认已失效')
      cancelReady(room, '房主已取消本次开局')
      publishTable(room)
    })

    bind('action', (action, room) => play(room, uid, action))

    function chips(event, handler) {
      bind(event, (body, room) => {
        requireThat(room?.ledger, '请先加入筹码牌桌房间')
        handler(body, room.ledger, room)
        updateReady(room)
        pruneLoans(room, Date.now())
        publishTable(room)
      })
    }

    chips('borrow', ({ lender, amount }, ledger, room) => {
      limit('loans:' + uid, 12, 30_000)
      requireThat(room.players.includes(lender) && online(users.get(lender)), '请向同桌在线牌友借筹码')
      const req = ledger.request(uid, lender, amount, Date.now() + loanMs)
      if (isBot(lender)) botLoanTimers.set(req.id, Date.now() + nextBotDelay())
    })

    chips('loanReply', ({ id, accept }, ledger, room) => {
      const playing = status(room) === 'playing'
      const r = ledger.reply(uid, id, accept, playing)
      if (accept) notifyLoan(r, playing ? '，已同意，待本手结算' : '，已完成转账')
      else emit(r.borrower, 'notice', `${user.name} 婉拒借出 ${r.amount} 筹码`)
    })

    chips('cancelLoan', ({ id }, ledger) => {
      const { lender } = ledger.cancel(uid, id)
      botLoanTimers.delete(id)
      emit(lender, 'notice', user.name + ' 已撤回借筹码申请')
    })

    chips('repay', ({ lender, amount, expectedDebt }, ledger, room) => {
      requireThat(status(room) !== 'playing', '请在两手牌之间还款')
      ledger.repay(uid, lender, amount, expectedDebt)
      emit(lender, 'notice', `${user.name} 已还你 ${amount} 筹码`)
    })

    bind('invite', ({ uid: to }, room) => {
      limit('invites:' + uid, 12, 30_000)
      const target = users.get(to)
      requireThat(target && !target.bot && online(target), '对方已离线')
      requireThat(target.roomId !== room.id, '已在同一房间')
      requireThat(status(room) !== 'playing', '请在本局结束后邀请')
      requireThat(room.players.length < seatLimit(room.type), '房间已满')
      for (const i of invitations.values()) {
        requireThat(i.to !== to || i.roomId !== room.id || i.expiresAt <= Date.now(), '已发送邀请，等待对方回应')
      }
      const invitation = { id: id(), from: uid, to, roomId: room.id, expiresAt: Date.now() + inviteMs }
      invitations.set(invitation.id, invitation)
      if (room.type === 'bluff' && ![...target.sockets].some(knowsBluff)) {
        emit(to, 'notice', user.name + ' 邀你玩夜猫酒馆，刷新页面后可接受邀请')
      }
      if (room.type === 'blast' && ![...target.sockets].some(knowsBlast)) {
        emit(to, 'notice', user.name + ' 邀你玩爆点 99，刷新页面后可接受邀请')
      }
      if (room.type === 'bull' && ![...target.sockets].some(knowsBull)) {
        emit(to, 'notice', user.name + ' 邀你玩牛头王，刷新页面后可接受邀请')
      }
      if (room.type === 'jinhua' && ![...target.sockets].some(knowsJinhua)) {
        emit(to, 'notice', user.name + ' 邀你玩炸金花，刷新页面后可接受邀请')
      }
      snapshot(to)
    })

    bind('respond', ({ id: invitationId, accept }) => {
      const i = invitations.get(invitationId)
      requireThat(i && i.to === uid && i.expiresAt > Date.now(), '邀请已失效')
      requireThat(typeof accept === 'boolean', '请求格式错误')
      if (accept) enter(user, rooms.get(i.roomId))
      else {
        invitations.delete(i.id)
        snapshot(uid)
      }
      emit(i.from, 'notice', user.name + (accept ? ' 接受了你的邀请' : ' 婉拒了你的邀请'))
    })

    bind('chat', ({ scope, text }, room) => {
      limit('chat:' + uid, 10, 5000)
      requireThat(scope === 'lobby' || (scope === 'room' && room), '消息频道无效')
      const message = { id: id(), uid, text: clean(text, 300, '消息'), at: Date.now() }
      const history = scope === 'room' ? room.chat : lobbyChat
      history.push(message)
      if (history.length > 50) history.shift()
      const data = { message, scope, roomId: scope === 'room' ? room.id : null }
      if (scope === 'lobby') io.emit('message', data)
      else for (const p of members(room)) emit(p, 'message', data)
    })

    bind('react', ({ emoji }, room) => {
      limit('reactions:' + uid, 5, 4000)
      requireThat(typeof emoji === 'string' && emoji.length <= 32 && /\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(emoji)
        && [...segmenter.segment(emoji)].length === 1, '请选择一个表情')
      const data = { id: id(), uid, roomId: room.id, at: Date.now(), emoji }
      for (const p of members(room)) emit(p, 'reaction', data)
    })

    bind('throwEmoji', ({ target, emoji, count }, room) => {
      requireThat(target !== uid && room.players.includes(target), '请选择桌上正在入座的牌友')
      requireThat(throwEmojis.has(emoji) && [1, 10, 100].includes(count), '请选择指定的表情和数量')
      limit('throws:' + uid, 5, 4000)
      if (count === 100) limit('volleys:' + uid, 2, 4000)
      const data = { id: id(), uid, target, emoji, count, roomId: room.id, at: Date.now() }
      for (const p of members(room)) emit(p, 'thrown', data)
    })
  })

  return {
    start() {
      // Only consume the handoff once the new listener has bound successfully.
      auth.handoff.clear()
      tick()
      clock = setInterval(tick, pulseMs)
      clock.unref()
    },
    register,
    profile,
    revoke(key) {
      for (const socket of io.sockets.sockets.values()) {
        if (socket.data.session.key === key) socket.disconnect(true)
      }
    },
    stop() {
      if (!clock || stopping) return
      auth.handoff.save(capture(state))
      stopping = true
      clearInterval(clock)
    }
  }
}
