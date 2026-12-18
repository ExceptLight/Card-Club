import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGame, act, timeout, seatLimit } from '../server/games.js'
import { chooseBotAction } from '../server/bots.js'

const deckSize = 122

test('随机人机决策在德州扑克（2～8人及短码）中始终合法且筹码守恒', () => {
  for (let n = 2; n <= 8; n++) {
    const ids = [...'abcdefgh'].slice(0, n)
    for (let round = 0; round < 5; round++) {
      const stacks = round === 4
        ? Object.fromEntries(ids.map((id, i) => [id, i === 0 ? 15 : 100 + i * 75]))
        : undefined
      const g = createGame('poker', ids, ids[round % n], stacks)
      const totalChips = g.players.reduce((s, p) => s + p.startingStack, 0)
      let steps = 0
      while (!g.done) {
        assert.ok(++steps < 300, 'poker hand exceeded step budget')
        const action = chooseBotAction(g, g.turn)
        assert.ok(action, 'bot must choose an action')
        act(g, g.turn, action)
        const liveSum = g.players.reduce((s, p) => s + p.stack, 0) + (g.done ? 0 : g.pot)
        assert.equal(liveSum, totalChips)
      }
      assert.ok(g.winners.length >= 1)
      assert.equal(g.players.reduce((s, p) => s + p.stack, 0), totalChips)
    }
  }
})

test('随机人机决策在变色风暴（2～8人）中始终合法且牌张守恒', () => {
  for (let n = 2; n <= 8; n++) {
    const ids = [...'abcdefgh'].slice(0, n)
    for (let round = 0; round < 4; round++) {
      const g = createGame('shift', ids, ids[round % n])
      let steps = 0
      while (!g.done) {
        assert.ok(++steps < 1200, 'shift game exceeded step budget')
        const action = chooseBotAction(g, g.turn)
        assert.ok(action)
        act(g, g.turn, action)
        const all = [g.top, ...g.deck, ...g.discards, ...g.players.flatMap(p => p.hand)]
        assert.equal(all.length, deckSize)
        assert.equal(new Set(all.map(c => c.id)).size, deckSize)
      }
      assert.ok(g.winners.length >= 1)
    }
  }
})

test('随机人机决策在夜猫酒馆（2～4人，含固定生命与左轮轮盘）中始终合法且正常结算', () => {
  for (const cfg of [{ mode: 'fixed', lives: 2 }, { mode: 'fixed', lives: 5 }, { mode: 'roulette' }]) {
    for (let n = 2; n <= 4; n++) {
      const ids = [...'abcd'].slice(0, n)
      for (let round = 0; round < 5; round++) {
        const g = createGame('bluff', ids, ids[round % n], undefined, cfg)
        let steps = 0
        while (!g.done) {
          assert.ok(++steps < 800, 'bluff game exceeded step budget')
          if (g.phase === 'reveal' || g.phase === 'shot') {
            timeout(g)
            continue
          }
          const action = chooseBotAction(g, g.turn)
          assert.ok(action)
          act(g, g.turn, action)
        }
        assert.equal(g.phase, 'finished')
        assert.equal(g.players.filter(p => p.lights > 0).length, 1)
        assert.equal(g.winners.length, 1)
      }
    }
  }
})

// Minimal Socket.IO v4 WebSocket client using Node's native WebSocket (no extra deps)
async function connectClient(base, name, password = 'password123') {
  let res = await fetch(base + '/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password, avatar: 0 }),
  })
  if (res.status === 409) {
    res = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, password }),
    })
  }
  assert.equal(res.status, 200, 'auth failed for ' + name)
  const cookie = res.headers.get('set-cookie').split(';')[0]
  const wsUrl = base.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket'
  const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie, Origin: base } })

  let state = null
  let nextAckId = 1
  const pendingAcks = new Map()
  const notices = []
  const waiters = []

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(state)) {
        const w = waiters.splice(i, 1)[0]
        clearTimeout(w.timer)
        w.resolve(state)
      }
    }
  }

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS connect timeout')), 5000)
    ws.onmessage = e => {
      const msg = String(e.data)
      if (msg.startsWith('0')) {
        ws.send('40' + JSON.stringify({ stacking: true, bluff: 1 }))
      } else if (msg === '2') {
        ws.send('3')
      } else if (msg.startsWith('40')) {
        clearTimeout(timer)
        resolve()
      } else if (msg.startsWith('42')) {
        const [event, payload] = JSON.parse(msg.slice(2))
        if (event === 'state') {
          state = payload
          notify()
        } else if (event === 'table' && state && state.room?.id === payload.room?.id) {
          state = { ...state, ...payload }
          notify()
        } else if (event === 'notice') {
          notices.push(payload)
        }
      } else if (msg.startsWith('43')) {
        const m = msg.match(/^43(\d+)(.*)$/)
        if (m) {
          const ackId = Number(m[1])
          const [payload] = JSON.parse(m[2])
          const fn = pendingAcks.get(ackId)
          if (fn) {
            pendingAcks.delete(ackId)
            fn(payload)
          }
        }
      } else if (msg.startsWith('44')) {
        clearTimeout(timer)
        reject(new Error('Socket connect error: ' + msg))
      }
    }
    ws.onerror = err => { clearTimeout(timer); reject(err) }
  })

  function emit(event, body = {}) {
    const ackId = nextAckId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAcks.delete(ackId)
        reject(new Error('Ack timeout for ' + event))
      }, 5000)
      pendingAcks.set(ackId, res => {
        clearTimeout(timer)
        resolve(res)
      })
      ws.send('42' + ackId + JSON.stringify([event, body]))
    })
  }

  function waitFor(pred, label = 'condition', ms = 8000) {
    if (state && pred(state)) return Promise.resolve(state)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex(w => w.resolve === resolve)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error('waitFor timed out: ' + label + ' | state=' + JSON.stringify({
          room: state?.room && { id: state.room.id, type: state.room.type, status: state.room.status, players: state.room.players },
          game: state?.game && { type: state.game.type, seq: state.game.seq, done: state.game.done, turn: state.game.turn, phase: state.game.phase },
        })))
      }, ms)
      waiters.push({ pred, resolve, timer })
    })
  }

  await waitFor(s => !!s?.me, 'initial me')
  return {
    get state() { return state },
    notices,
    emit,
    waitFor,
    close: () => { try { ws.close() } catch {} },
  }
}

async function hasSocketIo() {
  try {
    await import('socket.io')
    return true
  } catch {
    return false
  }
}

test('完整服务集成：三种游戏添加/移除人机、完整对局、借筹码、权限、房主转移与热重启恢复', async t => {
  if (!(await hasSocketIo())) {
    t.skip('socket.io not installed in local test environment')
    return
  }
  const { createApp } = await import('../server/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'night-paws-bots-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'club.sqlite')

  const app = createApp({
    dbPath, clubCode: '',
    botDelayMs: 20, pulseMs: 20, revealMs: 50, turnMs: 10_000, graceMs: 60_000,
  })
  await new Promise(r => app.server.listen(0, '127.0.0.1', r))
  const base = 'http://127.0.0.1:' + app.server.address().port
  let clients = []
  t.after(async () => {
    for (const c of clients) c.close()
    await app.close().catch(() => {})
  })

  const alice = await connectClient(base, 'AliceTest')
  const bob = await connectClient(base, 'BobTest')
  clients.push(alice, bob)

  // 1. Test all 3 games end-to-end with bots (use distinct host user per game so rapid test doesn't trip 40/5s rate limit)
  for (const type of ['poker', 'shift', 'bluff']) {
    const host = await connectClient(base, 'Host_' + type)
    clients.push(host)
    assert.equal((await host.emit('create', { type, name: type + '人机测试' })).ok, true)
    await host.waitFor(s => s.room?.type === type, type + ' create')

    // Add bots up to seatLimit and verify overflow is rejected
    const addCount = type === 'bluff' ? 3 : 2
    for (let i = 0; i < addCount; i++) {
      assert.equal((await host.emit('addBot')).ok, true)
    }
    await host.waitFor(s => s.room?.players.length === 1 + addCount, type + ' addBots')

    if (type === 'bluff') {
      // Room is now full (4/4)
      const fullRes = await host.emit('addBot')
      assert.equal(fullRes.ok, false)
      assert.match(fullRes.error, /已满/)
    }

    const botIds = host.state.room.players.filter(id => id !== host.state.me.id)
    assert.equal(botIds.length, addCount)
    for (const bid of botIds) {
      const u = host.state.users.find(x => x.id === bid)
      assert.equal(u?.bot, true)
      assert.equal(u?.online, true)
    }

    // Cannot set remark on bot or invite bot
    assert.equal((await host.emit('setRemark', { target: botIds[0], remark: '坏人机' })).ok, false)
    assert.equal((await host.emit('invite', { uid: botIds[0] })).ok, false)

    // Non-host watcher cannot add/remove bot
    const roomId = host.state.room.id
    assert.equal((await bob.emit('watch', { roomId })).ok, true)
    await bob.waitFor(s => s.room?.id === roomId, type + ' bob watch')
    assert.equal((await bob.emit('addBot')).ok, false)
    assert.equal((await bob.emit('removeBot')).ok, false)
    assert.equal((await bob.emit('leave')).ok, true)
    await bob.waitFor(s => !s.room, type + ' bob leave watch')

    if (type === 'bluff') {
      // Test switching room config between fixed lives and roulette before game start
      assert.equal((await host.emit('setConfig', { mode: 'fixed', lives: 5 })).ok, true)
      await host.waitFor(s => s.room?.config?.mode === 'fixed' && s.room?.config?.lives === 5, 'bluff setConfig fixed 5')
      assert.equal((await host.emit('setConfig', { mode: 'roulette' })).ok, true)
      await host.waitFor(s => s.room?.config?.mode === 'roulette', 'bluff setConfig roulette')
    }

    // Start the game and play through to completion with human + bots
    assert.equal((await host.emit('start')).ok, true)
    await host.waitFor(s => s.room?.status === 'playing' || s.game?.done, type + ' start')

    // Cannot add/remove bots or change config mid-game
    if (host.state.room.status === 'playing') {
      assert.equal((await host.emit('addBot')).ok, false)
      assert.equal((await host.emit('removeBot')).ok, false)
      if (type === 'bluff') assert.equal((await host.emit('setConfig', { mode: 'fixed', lives: 2 })).ok, false)
    }

    let safety = 0
    while (!host.state.game?.done) {
      assert.ok(++safety < 400, 'live game loop exceeded budget for ' + type)
      await host.waitFor(s => s.game?.done || s.game?.turn === s.me.id, type + ' turn or done #' + safety)
      const g = host.state.game
      if (g.done) break
      let action
      if (type === 'poker') {
        const o = g.options
        action = { type: o.call ? 'call' : 'check' }
      } else if (type === 'shift') {
        const cardId = g.playable[0]
        if (cardId) {
          const card = g.hand.find(c => c.id === cardId)
          action = card.color === 'wild'
            ? { type: 'play', card: cardId, color: 'red' }
            : { type: 'play', card: cardId }
        } else {
          action = { type: 'draw' }
        }
      } else {
        action = g.phase === 'trigger'
          ? { type: 'pull', seq: g.seq }
          : g.mustChallenge
            ? { type: 'challenge', seq: g.seq }
            : { type: 'play', cards: [g.hand[0].id], seq: g.seq }
      }
      let res = await host.emit('action', action)
      if (!res.ok && res.error?.includes('操作太频繁')) {
        await new Promise(r => setTimeout(r, 5100))
        if (host.state.game?.done || host.state.game?.turn !== host.state.me.id) continue
        res = await host.emit('action', action)
      }
      assert.equal(res.ok, true, type + ' action failed: ' + JSON.stringify(res))
      await host.waitFor(s => s.game?.done || s.game?.seq !== g.seq, type + ' seq advance #' + safety)
    }
    assert.equal(host.state.game.done, true)

    // Test poker borrowing chips from a bot between hands AND low-stack bot auto-ready
    if (type === 'poker') {
      const richBot = botIds.find(bid => host.state.room.ledger.stacks[bid] >= 100)
      if (richBot) {
        const beforeHost = host.state.room.ledger.stacks[host.state.me.id]
        const beforeBot = host.state.room.ledger.stacks[richBot]
        // Borrow enough to drop bot below 200 chips (to exercise bot auto-ready!) if possible
        const borrowAmt = Math.min(beforeBot - 100, 900)
        if (borrowAmt >= 50) {
          assert.equal((await host.emit('borrow', { lender: richBot, amount: borrowAmt })).ok, true)
          await host.waitFor(s => s.room.ledger.stacks[host.state.me.id] === beforeHost + borrowAmt, 'poker borrow from bot')
          assert.equal(host.state.room.ledger.stacks[richBot], beforeBot - borrowAmt)
          // Start next hand: bot has < 200 chips and should auto-confirm ready without hanging!
          assert.equal((await host.emit('start')).ok, true)
          await host.waitFor(s => s.room?.status === 'playing' || s.game?.done, 'poker low-stack bot auto-ready deal')
          // Fold or finish quickly
          while (!host.state.game?.done) {
            await host.waitFor(s => s.game?.done || s.game?.turn === s.me.id, 'poker hand2 turn')
            if (host.state.game.done) break
            const prevSeq = host.state.game.seq
            assert.equal((await host.emit('action', { type: 'fold' })).ok, true)
            await host.waitFor(s => s.game?.done || s.game?.seq !== prevSeq, 'poker hand2 fold')
          }
          // Repay 50 chips to bot
          const repayAmt = Math.min(50, host.state.room.ledger.stacks[host.state.me.id])
          if (repayAmt > 0) {
            const beforeRepay = host.state.room.ledger.stacks[host.state.me.id]
            assert.equal((await host.emit('repay', { lender: richBot, amount: repayAmt })).ok, true)
            await host.waitFor(s => s.room.ledger.stacks[host.state.me.id] === beforeRepay - repayAmt, 'poker repay bot')
          }
        }
      }
    }

    // Remove a specific bot and then remove another bot without specifying uid
    assert.equal((await host.emit('removeBot', { uid: botIds[0] })).ok, true)
    await host.waitFor(s => !s.room.players.includes(botIds[0]), type + ' removeBot uid')
    assert.equal((await host.emit('removeBot')).ok, true)
    await host.waitFor(s => s.room.players.length === 1 + addCount - 2, type + ' removeBot last')

    // Leave room -> since host is the last human, room dissolves and bots are purged
    assert.equal((await host.emit('leave')).ok, true)
    await host.waitFor(s => !s.room && s.rooms.length === 0, type + ' dissolve room')
    assert.equal(host.state.users.some(u => u.bot), false)
  }

  // 2. Host transfer must pick another human, never a bot
  assert.equal((await alice.emit('create', { type: 'shift', name: '房主交接测试' })).ok, true)
  await alice.waitFor(s => !!s.room)
  const transferRoomId = alice.state.room.id
  assert.equal((await alice.emit('addBot')).ok, true)
  assert.equal((await bob.emit('join', { roomId: transferRoomId })).ok, true)
  await bob.waitFor(s => s.room?.id === transferRoomId)
  // Non-host seated human cannot addBot
  assert.equal((await bob.emit('addBot')).ok, false)
  // Alice leaves -> Bob becomes host (not the bot!)
  assert.equal((await alice.emit('leave')).ok, true)
  await bob.waitFor(s => s.room?.host === bob.state.me.id)
  assert.equal((await bob.emit('addBot')).ok, true)
  await bob.waitFor(s => s.room?.players.length === 3)

  // 3. Graceful handoff restore with bots active mid-game
  assert.equal((await bob.emit('start')).ok, true)
  await bob.waitFor(s => s.room?.status === 'playing')
  const savedRoomId = bob.state.room.id
  bob.close()
  alice.close()
  clients = []
  await app.close()

  const app2 = createApp({
    dbPath, clubCode: '',
    botDelayMs: 20, pulseMs: 20, revealMs: 50, turnMs: 10_000, graceMs: 60_000,
  })
  await new Promise(r => app2.server.listen(0, '127.0.0.1', r))
  t.after(async () => { await app2.close().catch(() => {}) })
  const base2 = 'http://127.0.0.1:' + app2.server.address().port
  const bob2 = await connectClient(base2, 'BobTest')
  t.after(() => bob2.close())
  await bob2.waitFor(s => s.room?.id === savedRoomId)
  assert.equal(bob2.state.room.players.length, 3)
  assert.equal(bob2.state.room.players.filter(id => bob2.state.users.find(u => u.id === id)?.bot).length, 2)
  assert.equal((await bob2.emit('leave')).ok, true)
  await bob2.waitFor(s => !s.room && s.rooms.length === 0)
})
