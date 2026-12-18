import { id, requireThat } from './auth.js'

// One ledger per poker room. Seats can come and go without minting another buy-in.
export class PokerLedger {
  stacks = Object.create(null)
  debts = []
  requests = new Map()
  scheduled = []

  constructor(startingStack = 1000) {
    this.startingStack = startingStack
  }

  seat(uid) {
    this.stacks[uid] ??= this.startingStack
  }

  setStartingStack(amount) {
    this.startingStack = amount
    for (const uid of Object.keys(this.stacks)) this.stacks[uid] = amount
  }

  // Only called when the engine advances. Re-sending a finished game (e.g.
  // on reconnect) must not overwrite any transfers made between hands.
  sync(game) {
    for (const p of game.players) this.stacks[p.id] = p.stack
  }

  view(uid) {
    return {
      startingStack: this.startingStack,
      stacks: { ...this.stacks },
      debts: this.debts.map(d => ({ ...d })),
      scheduled: this.scheduled.map(r => ({ ...r })),
      requests: [...this.requests.values()].filter(r => r.borrower === uid || r.lender === uid)
    }
  }

  request(borrower, lender, amount, expiresAt) {
    requireThat(borrower !== lender, '不能向自己借筹码')
    this.checkAmount(lender, amount)
    requireThat(!this.scheduled.some(r => r.lender === lender && r.borrower === borrower),
      '对方已同意借出，请等待本手结算')
    for (const r of this.requests.values()) {
      requireThat(r.lender !== lender || r.borrower !== borrower, '已发出借筹码申请，等待对方回应')
    }
    const request = { id: id(), borrower, lender, amount, expiresAt }
    this.requests.set(request.id, request)
    return request
  }

  // Commitments limit other loans. The engine can still bet the full live stack.
  available(from) {
    const reserved = this.scheduled.reduce((sum, r) => sum + (r.lender === from ? r.amount : 0), 0)
    return Math.max(0, this.stacks[from] - reserved)
  }

  checkAmount(from, amount) {
    requireThat(Number.isSafeInteger(amount) && amount > 0, '请输入正整数筹码')
    requireThat(amount <= this.available(from), '可用筹码不足')
  }

  debt(borrower, lender) {
    return this.debts.find(d => d.borrower === borrower && d.lender === lender)
  }

  // Net opposing transfers so the pair always has at most one creditor.
  transfer(from, to, amount) {
    this.checkAmount(from, amount)
    const existing = this.debt(to, from) ?? this.debt(from, to)
    const outstanding = !existing ? 0 : existing.lender === from ? existing.amount : -existing.amount
    const net = outstanding + amount
    requireThat(Number.isSafeInteger(net) && Number.isSafeInteger(this.stacks[to] + amount), '筹码金额超出范围')
    this.stacks[from] -= amount
    this.stacks[to] += amount
    if (existing) this.debts.splice(this.debts.indexOf(existing), 1)
    if (net > 0) this.debts.push({ borrower: to, lender: from, amount: net })
    if (net < 0) this.debts.push({ borrower: from, lender: to, amount: -net })
  }

  reply(uid, requestId, accept, playing) {
    const r = this.requests.get(requestId)
    requireThat(r?.lender === uid && r.expiresAt > Date.now(), '借筹码申请已失效')
    requireThat(typeof accept === 'boolean', '请求格式错误')
    if (accept && playing) {
      this.checkAmount(uid, r.amount)
      const { id, borrower, lender, amount } = r
      this.scheduled.push({ id, borrower, lender, amount })
    } else if (accept) {
      this.transfer(r.lender, r.borrower, r.amount)
    }
    this.requests.delete(requestId)
    return r
  }

  // Called after the last engine sync. An earlier approval has priority.
  settleScheduled(notify) {
    for (const r of this.scheduled.splice(0)) {
      const funded = this.stacks[r.lender] >= r.amount
      if (funded) this.transfer(r.lender, r.borrower, r.amount)
      notify(r, funded)
    }
  }

  cancel(uid, requestId) {
    const r = this.requests.get(requestId)
    requireThat(r?.borrower === uid && r.expiresAt > Date.now(), '借筹码申请已失效')
    this.requests.delete(requestId)
    return r
  }

  repay(borrower, lender, amount, expectedDebt) {
    const debt = this.debt(borrower, lender)
    requireThat(debt, '没有这笔欠款')
    requireThat(expectedDebt === undefined || expectedDebt === debt.amount, '欠款已更新，请重新确认')
    requireThat(Number.isSafeInteger(amount) && amount <= debt.amount, '还款金额不能超过欠款')
    this.transfer(borrower, lender, amount)
  }
}
