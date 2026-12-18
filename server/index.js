import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFile, stat } from 'node:fs/promises'
import { Server } from 'socket.io'
import { ClientError, openAuth, requireThat } from './auth.js'
import { createPlatform } from './platform.js'
import { handoffVersion } from './continuity.js'

const project = fileURLToPath(new URL('../', import.meta.url))
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.png': 'image/png',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.webmanifest': 'application/manifest+json'
}

async function serveFile(req, res, root, path) {
  requireThat(req.method === 'GET' || req.method === 'HEAD', '不支持的请求方法', 405)
  let url
  try { url = decodeURIComponent(path) } catch { throw new ClientError('地址无效') }
  const file = resolve(root, '.' + (extname(url) ? url : '/index.html'))
  const type = types[extname(file)]
  requireThat(file.startsWith(root + sep) && !file.includes('\0') && type, '文件不存在', 404)
  const info = await stat(file).catch(err => {
    if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(err.code)) throw new ClientError('文件不存在', 404)
    throw err
  })
  requireThat(info.isFile(), '文件不存在', 404)
  const etag = `W/"${info.size}-${info.mtimeMs}"`
  res.setHeader('ETag', etag)
  res.setHeader('Cache-Control', /^\/assets\/.+-[\w-]{8,}\./.test(url)
    ? 'public, max-age=31536000, immutable' : 'no-cache')
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304)
    return res.end()
  }
  const data = req.method === 'HEAD' ? undefined : await readFile(file)
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data?.length ?? info.size
  })
  res.end(data)
}

function allowed(req) {
  const origin = req.headers.origin
  if (!origin) return true
  return origin === 'https://' + req.headers.host || origin === 'http://' + req.headers.host
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

export function createApp(options = {}) {
  const dist = resolve(options.dist ?? resolve(project, 'dist'))
  const auth = openAuth({
    dbPath: options.dbPath ?? process.env.DB_PATH ?? resolve(project, 'data/club.sqlite'),
    clubCode: options.clubCode ?? process.env.CLUB_CODE?.trim(),
    secureCookie: options.secureCookie ?? process.env.SECURE_COOKIE === '1',
    trustProxy: options.trustProxy ?? process.env.TRUST_PROXY === '1'
  })

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'same-origin')
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      if (pathname.startsWith('/api/')) {
        requireThat(allowed(req), '请求来源无效', 403)
        if (req.method === 'GET' && pathname === '/api/health') {
          res.setHeader('X-Table-Handoff', handoffVersion)
          return json(res, 200, { ok: true })
        }
        return json(res, 200, await auth.handle(req, res, pathname, platform))
      }
      await serveFile(req, res, dist, pathname)
    } catch (error) {
      if (!(error instanceof ClientError)) console.error('HTTP request failed:', error)
      if (!res.headersSent) {
        json(res, error instanceof ClientError ? error.status : 500, {
          error: error instanceof ClientError ? error.message : '服务暂不可用'
        })
      }
    }
  })

  const io = new Server(server, {
    serveClient: false,
    maxHttpBufferSize: 8192,
    allowRequest: (req, done) => done(null, allowed(req))
  })
  const platform = createPlatform(io, auth, {
    turnMs: options.turnMs ?? 45_000, graceMs: options.graceMs ?? 90_000,
    inviteMs: options.inviteMs ?? 90_000, loanMs: options.loanMs ?? 30_000,
    pulseMs: options.pulseMs ?? 250, revealMs: options.revealMs ?? 3200,
    botDelayMs: options.botDelayMs
  })
  server.once('listening', platform.start)
  return {
    server,
    close: async () => {
      platform.stop()
      await io.close()
      auth.close()
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077)
  const app = createApp()
  const host = process.env.HOST || '127.0.0.1'
  app.server.listen(Number(process.env.PORT || 3001), host, () => {
    console.log(`Card server listening on ${host}:${app.server.address().port}`)
  })
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    void app.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}
