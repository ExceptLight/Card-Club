import { PokerLedger } from './ledger.js'

// A single-use handoff between compatible versions of the same service.
// Keep private cards and deck order in the service database, never in dist,
// the health endpoint, a public game view, or the release artifact.
export const handoffVersion = 1

export function capture({ users, rooms, invitations, lobbyChat }) {
  const away = []
  for (const user of users.values()) {
    if (user.roomId && user.leaveAt) away.push([user.id, user.leaveAt])
  }
  return {
    version: handoffVersion, savedAt: Date.now(), away, lobbyChat,
    invitations: [...invitations.values()],
    rooms: [...rooms.values()].map(room => {
      if (!room.ledger) return room
      const ledger = room.ledger
      return { ...room, ledger: { ...ledger, requests: [...ledger.requests.values()] } }
    })
  }
}

export function restore(data, { users, rooms, invitations, lobbyChat }, graceMs) {
  if (!data) return
  if (data.version !== handoffVersion || !Number.isSafeInteger(data.savedAt)) {
    throw new Error('不兼容的牌局存档，保留原数据并停止启动')
  }
  const now = Date.now()
  const away = new Map(data.away)
  // A planned stop is not a player timeout. Allow a short first reconnect
  // without giving already disconnected users a new 90-second grace period.
  const pause = Math.max(0, now - data.savedAt) + 2500
  for (const room of data.rooms) {
    if (rooms.has(room.id) || !room.players.includes(room.host)) throw new Error('牌桌存档无效')
    for (const uid of [...room.players, ...room.watchers]) {
      const user = users.get(uid)
      if (!user || user.roomId) throw new Error('存档中的座位和账号不匹配')
      user.roomId = room.id
      user.leaveAt = away.get(uid) ?? now + graceMs
    }
    if (room.type === 'poker') {
      const { stacks, requests, debts, scheduled } = room.ledger
      const ledger = new PokerLedger()
      Object.assign(ledger.stacks, stacks)
      ledger.debts = debts
      ledger.scheduled = scheduled
      for (const r of requests) {
        if (r.expiresAt <= data.savedAt) continue
        r.expiresAt += pause
        ledger.requests.set(r.id, r)
      }
      room.ledger = ledger
    }
    if (room.deadline) room.deadline += pause
    rooms.set(room.id, room)
  }
  for (const invite of data.invitations) {
    if (invite.expiresAt <= data.savedAt) continue
    invite.expiresAt += pause
    invitations.set(invite.id, invite)
  }
  lobbyChat.push(...data.lobbyChat)
}
