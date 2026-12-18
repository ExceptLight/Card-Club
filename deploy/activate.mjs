// One-time bridge for the legacy service that cannot export its tables.
// Run only after the tested server files have been installed. A change of
// service PID cancels this job. A probe error must never trigger a restart.
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const run = (command, args) => execFileSync(command, args, { encoding:'utf8', timeout:5000 }).trim()
const currentPid = () => run('systemctl', ['show','night-paws.service','-p','MainPID','--value'])
const sockets = () => run('ss', ['-Htan', 'sport = :3001'])

export function idleProbe() {
  let since, last
  return (table, now) => {
    const rows = table.trim().split('\n')
    // Require a live listener with no pending accepts. Include closing sockets
    // and polling requests, and restart the wait after a gap in sampling.
    if (rows.length !== 1 || !/^LISTEN\s+0\s+\d+\s+127\.0\.0\.1:3001\s/.test(rows[0])) {
      since = undefined
      return false
    }
    if (since == null || now - last > 6000) since = now
    last = now
    // Old server releases all disconnected seats after 90 seconds.
    return now - since >= 120000
  }
}

async function activate(pid) {
  if (!/^[1-9][0-9]*$/.test(pid)) throw new Error('缺少要交接的进程号')
  const quiet = idleProbe()
  console.log('等待连续两分钟空闲后启用牌桌交接')
  while (currentPid() === pid) {
    if (quiet(sockets(), performance.now()) && currentPid() === pid &&
        quiet(sockets(), performance.now())) {
      execFileSync('systemctl',['restart','night-paws.service'], {timeout:60000})
      for (let i=0;i<20;i++) {
        await sleep(500)
        const res=await fetch('http://127.0.0.1:3001/api/health',{signal:AbortSignal.timeout(1500)}).catch(()=>null)
        if (res?.ok && res.headers.get('x-table-handoff')==='1') {
          console.log('牌桌交接已启用')
          return
        }
      }
      throw new Error('未通过新服务健康检查')
    }
    await sleep(2000)
  }
  console.log('原进程已退出，取消切换')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await activate(process.argv[2])
}
