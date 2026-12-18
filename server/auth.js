import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const hash = value => createHash('sha256').update(value).digest('hex')
const lifetime = 30 * 86400 * 1000
const cookieName = 'club_session'

export const id = () => randomBytes(12).toString('base64url')
export class ClientError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function requireThat(ok, message, status) {
  if (!ok) throw new ClientError(message, status)
}

export function clean(value, limit, label) {
  requireThat(typeof value === 'string', label + '格式不正确')
  const text = value.trim().normalize('NFC')
  requireThat(text.length && /[^\s\p{Cf}]/u.test(text) && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text), '请输入有效的' + label)
  requireThat([...text].length <= limit, label + '不能超过 ' + limit + ' 个字')
  return text
}

const canonicalName = name => name.normalize('NFKC').toLowerCase()
function checkAvatar(avatar) {
  requireThat(Number.isInteger(avatar) && avatar >= 0 && avatar <= 7, '请选择有效的头像')
}

// A shared limiter per user or address also covers multiple tabs and reconnects.
export function makeLimiter() {
  const limits = new Map()
  return (key, max, ms) => {
    const now = Date.now()
    let old = limits.get(key)
    if (!old || now >= old.until) {
      if (limits.size >= 500) {
        for (const [k, v] of limits) if (now >= v.until) limits.delete(k)
      }
      old = { count: 0, until: now + ms }
      limits.set(key, old)
    }
    requireThat(++old.count <= max, '操作太频繁，请稍后重试', 429)
  }
}

async function readJSON(req) {
  requireThat(req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json', '请使用 JSON 格式', 415)
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    requireThat(size <= 4096, '请求内容过长', 413)
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
  requireThat(data && typeof data === 'object' && !Array.isArray(data), '请求格式错误')
  return data
}

function handoffStore(db) {
  db.exec('CREATE TABLE IF NOT EXISTS handoff (slot INTEGER PRIMARY KEY CHECK(slot=1), payload TEXT NOT NULL) STRICT')
  const put = db.prepare('INSERT OR REPLACE INTO handoff VALUES (1, ?)')
  const read = db.prepare('SELECT payload FROM handoff WHERE slot=1')
  const remove = db.prepare('DELETE FROM handoff WHERE slot=1')
  return {
    load() {
      const row = read.get()
      return row ? JSON.parse(row.payload) : null
    },
    save(state) { put.run(JSON.stringify(state)) },
    clear() { remove.run() }
  }
}

export function openAuth({ dbPath, clubCode, secureCookie, trustProxy }) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, canonical TEXT NOT NULL UNIQUE,
      avatar INTEGER NOT NULL, salt TEXT NOT NULL, digest BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS remarks (
      owner TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      remark TEXT NOT NULL,
      PRIMARY KEY (owner, target), CHECK (owner <> target)
    ) STRICT;`)
  const stmt = {
    list: db.prepare('SELECT id, name, avatar FROM users ORDER BY rowid'),
    find: db.prepare('SELECT id, salt, digest FROM users WHERE canonical = ?'),
    create: db.prepare('INSERT OR IGNORE INTO users VALUES (?, ?, ?, ?, ?, ?)'),
    update: db.prepare('UPDATE OR IGNORE users SET name=?, canonical=?, avatar=? WHERE id=?'),
    remarks: db.prepare('SELECT target, remark FROM remarks WHERE owner=?'),
    setRemark: db.prepare('INSERT OR REPLACE INTO remarks (owner, target, remark) VALUES (?, ?, ?)'),
    clearRemark: db.prepare('DELETE FROM remarks WHERE owner=? AND target=?'),
    session: db.prepare('SELECT uid, expires FROM sessions WHERE token = ? AND expires > ?'),
    issue: db.prepare('INSERT INTO sessions VALUES (?, ?, ?)'),
    expire: db.prepare('DELETE FROM sessions WHERE expires <= ?'),
    revoke: db.prepare('DELETE FROM sessions WHERE token = ?')
  }
  const limit = makeLimiter()
  const cookie = (token, seconds) => `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secureCookie ? '; Secure' : ''}`
  const dummySalt = id()

  function updateProfile(uid, nickname, avatar) {
    const name = clean(nickname, 16, '昵称')
    checkAvatar(avatar)
    requireThat(stmt.update.run(name, canonicalName(name), avatar, uid).changes === 1, '这个昵称已被使用', 409)
    return { name, avatar }
  }

  function remarks(uid) {
    return Object.fromEntries(stmt.remarks.all(uid).map(r => [r.target, r.remark]))
  }

  function setRemark(uid, target, value) {
    requireThat(typeof value === 'string', '备注格式不正确')
    if (!value.trim()) stmt.clearRemark.run(uid, target)
    else stmt.setRemark.run(uid, target, clean(value, 16, '备注'))
  }

  function session(req) {
    const token = req.headers.cookie?.match(/(?:^|;\s*)club_session=([\w-]{43})(?:;|$)/)?.[1]
    if (!token) return null
    const key = hash(token)
    const row = stmt.session.get(key, Date.now())
    return row ? { ...row, key } : null
  }

  async function handle(req, res, pathname, platform) {
    const current = session(req)
    if (req.method === 'GET' && pathname === '/api/me') {
      return { me: current ? platform.profile(current.uid) : null, requiresCode: !!clubCode }
    }
    const register = pathname === '/api/register'
    requireThat(req.method === 'POST' && (register || pathname === '/api/login' || pathname === '/api/logout'), '地址不存在', 404)
    // Use only the final proxy hop's address, never an untrusted client prefix.
    const ip = (trustProxy && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress
    limit('post:' + ip, 150, 60_000)
    const body = await readJSON(req)
    if (pathname === '/api/logout') {
      if (current) {
        stmt.revoke.run(current.key)
        platform.revoke(current.key)
      }
      res.setHeader('Set-Cookie', cookie('', 0))
      return { ok: true }
    }

    const name = clean(body.name, 16, '昵称')
    const canonical = canonicalName(name)
    const password = body.password
    requireThat(typeof password === 'string' && [...password].length >= 6 && [...password].length <= 128, '密码长度应为 6 到 128 个字符')
    let uid
    if (register) {
      limit('signup:' + ip, 50, 600_000)
      requireThat(!clubCode || (typeof body.code === 'string' && timingSafeEqual(Buffer.from(hash(body.code.trim())), Buffer.from(hash(clubCode)))), '邀请码不正确', 403)
      const avatar = body.avatar ?? 0
      checkAvatar(avatar)
      const salt = id()
      const digest = await derive(password, salt, 64)
      uid = id()
      requireThat(stmt.create.run(uid, name, canonical, avatar, salt, digest).changes === 1, '这个昵称已被使用', 409)
      platform.register({ id: uid, name, avatar })
    } else {
      limit('login:' + ip + ':' + canonical, 12, 120_000)
      const account = stmt.find.get(canonical)
      const digest = await derive(password, account?.salt ?? dummySalt, 64)
      // The account could have changed its login name while scrypt was running.
      requireThat(account && timingSafeEqual(digest, account.digest) && stmt.find.get(canonical)?.id === account.id, '昵称或密码错误', 401)
      uid = account.id
    }

    if (current) {
      stmt.revoke.run(current.key)
      platform.revoke(current.key)
    }
    const token = randomBytes(32).toString('base64url')
    stmt.expire.run(Date.now())
    stmt.issue.run(hash(token), uid, Date.now() + lifetime)
    res.setHeader('Set-Cookie', cookie(token, lifetime / 1000))
    return { me: platform.profile(uid) }
  }

  return { handle, session, users: stmt.list.all(), updateProfile, remarks, setRemark, handoff: handoffStore(db), close: () => db.close() }
}
