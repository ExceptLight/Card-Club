// Publish a tested, API-compatible Vite build in place. No process restart.
// Keep immutable asset URLs from older tabs. Commit the HTML entry last.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

async function list(root) {
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile()) files.push(entry.name)
    else if (entry.isDirectory()) {
      for (const name of await list(join(root, entry.name))) files.push(join(entry.name, name))
    } else throw new Error('发布包不能含链接或设备文件')
  }
  return files
}

export async function publish(source, target) {
  const files = await list(source)
  if (files.some(name => !name.startsWith('assets/') && !/^(index\.html|[^/]+\.(webp|svg|png|ico))$/.test(name))) {
    throw new Error('请只发布 dist 中的静态文件')
  }
  const html = await readFile(join(source, 'index.html'), 'utf8')
  const refs = [...html.matchAll(/"\.\/(assets\/[^"]+)"/g)].map(m => m[1])
  if (!refs.some(name => name.endsWith('.js')) || refs.some(name => !files.includes(name))) {
    throw new Error('首页引用了缺失的资源')
  }
  files.splice(files.indexOf('index.html'), 1)
  files.push('index.html')
  const updates = []
  for (const name of files) {
    const dest = join(target, name)
    const data = await readFile(join(source, name))
    const old = await readFile(dest).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (old?.equals(data)) continue
    if (old && name.startsWith('assets/')) throw new Error('资源地址冲突，保留旧版文件')
    updates.push({ dest, data })
  }
  for (const { dest, data } of updates) {
    await mkdir(dirname(dest), {recursive:true, mode:0o755})
    const tmp = dest + '.' + randomUUID() + '.new'
    await writeFile(tmp, data, {flag:'wx', mode:0o644})
    await rename(tmp, dest)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o022)
  if (!process.argv[2]) throw new Error('请提供已验证的新版 dist 目录')
  await publish(resolve(process.argv[2]), '/opt/night-paws/dist')
  console.log('页面发布完成。旧页面继续运行，玩家可自行刷新。')
}
