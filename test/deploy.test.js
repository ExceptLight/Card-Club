import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { idleProbe } from '../deploy/activate.mjs'
import { publish } from '../deploy/publish.mjs'

const listener = 'LISTEN  0  511  127.0.0.1:3001  0.0.0.0:*'
const client = 'ESTAB   0  0    127.0.0.1:3001  127.0.0.1:52401'

function expectQuietPeriod(probe, start) {
  for (let ms = 0; ms < 120000; ms += 2000) assert.equal(probe(listener, start + ms), false)
  assert.equal(probe(listener, start + 119999), false)
  assert.equal(probe(listener, start + 120000), true)
}

test('旧进程断连保座期内不切换，连续空闲两分钟才允许切换', () => {
  const probe = idleProbe()
  assert.equal(probe(listener + '\n' + client, 0), false)
  expectQuietPeriod(probe, 2000)
})

test('空探测、监听地址异常、待接收连接、活动连接及关闭中的连接都打断空闲计时', () => {
  for (const sample of [
    '', '  \n', 'ss: failed', listener.replace('3001', '3002'), listener.replace(' 0 ', ' 1 '),
    listener + '\n' + client, client + '\n' + listener, listener + '\n' + client.replace('ESTAB', 'TIME-WAIT')
  ]) {
    const probe = idleProbe()
    for (let ms = 0; ms < 120000; ms += 2000) probe(listener, ms)
    assert.equal(probe(sample, 120000), false, sample)
    expectQuietPeriod(probe, 122000)
  }
})

test('采样中断超过六秒时不能把盲区算进空闲时长', () => {
  const probe = idleProbe()
  for (let ms = 0; ms <= 114000; ms += 6000) assert.equal(probe(listener, ms), false)
  expectQuietPeriod(probe, 120001)
})

const page = id => '<link href="./assets/' + id + '.css"><script src="./assets/' + id + '.js"></script>'
const text = (root, path) => readFile(join(root, path), 'utf8')

async function builds(t) {
  const root = await mkdtemp(join(tmpdir(), 'night-paws-release-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function build(id) {
    const dir = join(root, id)
    await mkdir(join(dir, 'assets'), { recursive: true })
    await writeFile(join(dir, 'index.html'), page(id))
    for (const ext of ['js', 'css']) await writeFile(join(dir, 'assets', id + '.' + ext), id + '-' + ext)
    return dir
  }
  return { live: await build('old'), next: await build('new') }
}

async function verifyOldFiles(live) {
  assert.equal(await text(live, 'assets/old.js'), 'old-js')
  assert.equal(await text(live, 'assets/old.css'), 'old-css')
}

test('前端发布切换首页且保留旧资源，重复发布同一包仍可读取两版资源', async t => {
  const { live, next } = await builds(t)
  for (let i = 0; i < 2; i++) {
    await publish(next, live)
    assert.equal(await text(live, 'index.html'), page('new'))
    assert.equal(await text(live, 'assets/new.js'), 'new-js')
    assert.equal(await text(live, 'assets/new.css'), 'new-css')
    await verifyOldFiles(live)
  }
})

test('缺资源、无入口脚本或包含链接的发布包不能替换线上页面', async t => {
  const { live, next } = await builds(t)
  for (const html of [page('missing'), page('new').replace('new.css', 'missing.css'), '<html></html>']) {
    await writeFile(join(next, 'index.html'), html)
    await assert.rejects(publish(next, live), /缺失的资源/)
    assert.equal(await text(live, 'index.html'), page('old'))
    await verifyOldFiles(live)
  }
  await writeFile(join(next, 'index.html'), page('new'))
  await symlink('index.html', join(next, 'alias.html'))
  await assert.rejects(publish(next, live), /链接/)
  assert.equal(await text(live, 'index.html'), page('old'))
  await verifyOldFiles(live)
})

test('同一资源地址内容冲突时保留旧资源与原入口', async t => {
  const { live, next } = await builds(t)
  await writeFile(join(next, 'assets/old.js'), 'different')
  await writeFile(join(next, 'index.html'), page('new').replace('new.js', 'old.js'))
  await assert.rejects(publish(next, live), /冲突/)
  assert.equal(await text(live, 'index.html'), page('old'))
  await verifyOldFiles(live)
})
