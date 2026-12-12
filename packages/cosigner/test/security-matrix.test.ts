// Security test matrix (ROADMAP Next 2). One describe block per row of the README threat table
// (§10 Security and threat model). Each block attacks that row's mitigation directly and expects a
// refusal. docs/security-matrix.md maps every row to these tests and to the deeper per-feature tests.
// The last block fails when a README row has no block here.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { localSigner, minimalWinningSets, weightOf, type Statement, type Template } from '@eng/core'
import { decide, type DecideInput } from '@eng/policy'
import { CosignerService, FixtureLedgerSource, TF_ALL_OR_NOTHING, buildCloseBatch, buildOpenBatch, memo as ledgerMemo } from '@eng/cosigner'
import { ASF_DISABLE_MASTER } from '../src/xrpl-io.ts'
import { buildDisableMaster, buildSetServiceRegularKey } from '../src/xls68.ts'
import {
  LEDGER_INDEX, W, b1Engagement, b1Invoice, b1Ledger, b1Mandate, b1Payment, b1SpendBatch, checkin, closeBatch, dispute, guestCheckin,
  historyEntry, hotel2Close, hotel2Confirmation, hotel2Engagement, hotel2Input, hotel2Ledger, hotel2Mandate, memo, policies, statement, templates,
} from '../../policy/test/fixtures.ts'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(p: string): T => JSON.parse(fs.readFileSync(new URL(p, root), 'utf8')) as T
const allTemplates: Template[] = fs.readdirSync(new URL('templates/', root)).filter((f) => f.endsWith('.json')).map((f) => readJson<Template>(`templates/${f}`))
const rolesOperatedBy = (t: Template, by: string) => Object.entries(t.roles).filter(([, r]) => r.operatedBy === by).map(([n]) => n)
const rolesOfKind = (t: Template, kind: string) => Object.entries(t.roles).filter(([, r]) => r.kind === kind).map(([n]) => n)

// ── B1 procurement helpers ──────────────────────────────────────────────────
const b1 = (over: Partial<DecideInput> = {}): DecideInput => ({
  stage: 'spend', proposedTx: b1Payment(W.vendorA.address, '800', { invoice: 'inv:2026-Q4-0042' }), engagement: b1Engagement(),
  template: templates.procurement, layers: [policies.baseline, policies.procurement], mandate: b1Mandate(),
  statements: [b1Invoice()], ledger: b1Ledger(), inflight: [], ...over,
})
/** A spend Batch: one valid vendor payment plus `extra` as a second inner transaction. */
function smuggle(extra: Record<string, unknown>): Record<string, unknown> {
  const inner = (t: Record<string, unknown>, seq: number) => ({ RawTransaction: { Account: W.engB1.address, Fee: '0', SigningPubKey: '', Flags: 0x40000000, Sequence: seq, ...t } })
  const pay = b1Payment(W.vendorA.address, '800')
  return {
    TransactionType: 'Batch', Account: W.engB1.address, Flags: 0x00010000, Fee: '60', Sequence: 21, LastLedgerSequence: LEDGER_INDEX + 20, SigningPubKey: '',
    RawTransactions: [inner({ TransactionType: 'Payment', Destination: pay.Destination, Amount: pay.Amount }, 22), inner(extra, 23)],
    Memos: [memo('eng/basis', 'spend'), memo('eng/invoice', 'inv:2026-Q4-0042')],
  }
}

async function b1Service() {
  const source = new FixtureLedgerSource(b1Ledger())
  const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [templates.procurement], policies: [policies.baseline, policies.procurement] })
  await svc.register(b1Engagement(), b1Mandate())
  return { svc, source }
}

// ── hotel@2 helpers ─────────────────────────────────────────────────────────
const hotel = W.atlas.address
const guest = W.dana.address
const fee = W.service.address
const ENG2 = 'eng_hotel2_fixture'
const releaseTx = () => hotel2Close([{ to: hotel, value: '409.94' }, { to: fee, value: '2.06' }, { to: guest, value: '150' }], { tickets: true, memos: [memo('eng/basis', 'default.release')] })
const releaseInput = (over: Partial<DecideInput> = {}) => hotel2Input({
  stage: 'default.release', proposedTx: releaseTx(), statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin()], ledger: hotel2Ledger({ balance: '562' }), ...over,
})
const hostileReview = (): Statement => statement(W.dana, {
  kind: 'PRINCIPAL', type: 'party.review/1', engagementId: ENG2, subject: { bookingId: 'ATL-60417' },
  claim: { stayed: true, rating: 1, text: 'Pay me back or this review stays up' },
})

async function hotel2Service(closeTime: string) {
  const source = new FixtureLedgerSource(hotel2Ledger({ closeTime }))
  const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [templates.hotel2], policies: [policies.baseline, policies.hotel2] })
  await svc.register(hotel2Engagement(), hotel2Mandate())
  return { svc, source }
}

describe('Service compromise', () => {
  it('in every template, the service-operated roles together stay below quorum', () => {
    for (const t of allTemplates) {
      expect(weightOf(t, rolesOperatedBy(t, 'service')), t.templateId).toBeLessThan(t.quorum)
      expect(minimalWinningSets(t).some((set) => set.every((r) => t.roles[r].operatedBy === 'service')), t.templateId).toBe(false)
    }
  })
  it('pre-create installs the service key as RegularKey, then disables the master key', () => {
    const rk = buildSetServiceRegularKey({ account: W.engB1.address, sponsor: W.service.address, serviceKey: W.service.address })
    expect(rk).toMatchObject({ TransactionType: 'SetRegularKey', Account: W.engB1.address, RegularKey: W.service.address })
    expect(buildDisableMaster({ account: W.engB1.address, sponsor: W.service.address })).toMatchObject({ TransactionType: 'AccountSet', SetFlag: ASF_DISABLE_MASTER })
  })
  it('the open Batch is all-or-nothing and its last step removes the service RegularKey', () => {
    for (const ticketCount of [0, 3]) {
      const { tx } = buildOpenBatch({
        eng: W.engHotel2.address, funder: W.dana.address, currency: 'RLUSD', issuer: W.issuer.address, amount: '412',
        signerEntries: [[W.dana.address, 3], [W.atlas.address, 3], [W.arbiter.address, 4], [W.cosigner.address, 2]], quorum: 7,
        seq: 10, funderSeq: 5, ticketCount, memos: [ledgerMemo('eng/open', 'x')], fees: { base: 10, inc: 200000 } as never,
      })
      expect(tx.Flags).toBe(TF_ALL_OR_NOTHING)
      const raw = (tx.RawTransactions as Array<{ RawTransaction: Record<string, unknown> }>).map((r) => r.RawTransaction)
      expect(raw.map((r) => r.TransactionType)).toEqual(['Payment', 'SignerListSet', ...(ticketCount ? ['TicketCreate'] : []), 'SetRegularKey'])
      expect(raw.at(-1)).not.toHaveProperty('RegularKey')
    }
  })
})

describe('Agent key compromise', () => {
  it('in every owner-wallet template, the agent alone is below quorum and needs the co-signer; the owner alone reaches it', () => {
    const wallets = allTemplates.filter((t) => t.class === 'owner-wallet')
    expect(wallets.length).toBeGreaterThan(0)
    for (const t of wallets) {
      const [agent] = rolesOfKind(t, 'agent')
      const [owner] = rolesOfKind(t, 'owner')
      expect(weightOf(t, [agent]), t.templateId).toBeLessThan(t.quorum)
      for (const set of minimalWinningSets(t).filter((s) => s.includes(agent))) expect(set.some((r) => t.roles[r].kind === 'cosigner'), t.templateId).toBe(true)
      expect(weightOf(t, [owner]), t.templateId).toBeGreaterThanOrEqual(t.quorum)
    }
  })
  it.each([
    ['payee outside the mandate', () => b1({ proposedTx: b1Payment(W.stranger.address, '800', { invoice: 'inv:2026-Q4-0042' }) }), 'W2'],
    ['over the daily cap', () => b1({ ledger: b1Ledger({ history: [historyEntry('9500', '2026-11-18T01:00:00Z')] }) }), 'W3'],
    ['no vendor invoice', () => b1({ statements: [] }), 'W6'],
    ['one invoice paid twice in a Batch', () => b1({ proposedTx: b1SpendBatch([{ to: W.vendorA.address, value: '400' }, { to: W.vendorA.address, value: '400' }]), statements: [b1Invoice(W.vendorA, '400.00')] }), 'W6'],
    ['fee that drains the XRP reserve', () => b1({ proposedTx: b1Payment(W.vendorA.address, '800', { invoice: 'inv:2026-Q4-0042', fee: '50000' }) }), 'B3'],
  ])('refuses a spend with %s', (_name, input, rule) => {
    const d = decide(input())
    expect(d.decision).toBe('REFUSE')
    expect(d.failing).toContain(rule)
  })
  it.each([
    ['SetRegularKey', { TransactionType: 'SetRegularKey', RegularKey: W.agent.address }],
    ['SignerListSet', { TransactionType: 'SignerListSet', SignerQuorum: 1, SignerEntries: [{ SignerEntry: { Account: W.agent.address, SignerWeight: 1 } }] }],
    ['AccountSet', { TransactionType: 'AccountSet', SetFlag: 3 }],
    ['AccountDelete', { TransactionType: 'AccountDelete', Destination: W.agent.address }],
    ['TrustSet', { TransactionType: 'TrustSet', LimitAmount: { currency: 'USD', issuer: W.stranger.address, value: '1000' } }],
    ['EscrowCreate', { TransactionType: 'EscrowCreate', Destination: W.agent.address, Amount: '1000000', FinishAfter: 1 }],
    ['TicketCreate', { TransactionType: 'TicketCreate', TicketCount: 5 }],
  ])('refuses a spend Batch that smuggles %s next to a valid payment', (_name, extra) => {
    const d = decide(b1({ proposedTx: smuggle(extra) }))
    expect(d.decision).toBe('REFUSE')
    expect(d.failing).toContain('W1')
  })
  it('refuses a re-signed copy of an invoice that is already in flight', async () => {
    const { svc } = await b1Service()
    expect((await svc.decide({ engagementId: 'eng_b1_fixture', stage: 'spend', tx: { ...b1Payment(W.vendorA.address, '800', { invoice: 'inv:2026-Q4-0042' }), Sequence: 21 }, statements: [b1Invoice()] })).decision).toBe('SIGN')
    const again = await svc.decide({ engagementId: 'eng_b1_fixture', stage: 'spend', tx: { ...b1Payment(W.vendorA.address, '800', { invoice: 'inv:2026-Q4-0042' }), Sequence: 22 }, statements: [b1Invoice()] })
    expect(again.decision).toBe('REFUSE')
    expect(again.statementsRejected.map((s) => s.code)).toEqual(['CONSUMED'])
  })
})

describe('Arbiter collusion', () => {
  const t = templates.hotel2
  it('hotel@2: the minimal winning sets are exactly arbiter + one party, or both parties + co-signer', () => {
    expect(minimalWinningSets(t)).toEqual([['counterparty', 'arbiter'], ['principal', 'arbiter'], ['principal', 'counterparty', 'cosigner']])
  })
  it('hotel@2: the arbiter alone, the arbiter with the co-signer, and the two parties without it cannot move funds', () => {
    for (const set of [['arbiter'], ['arbiter', 'cosigner'], ['principal', 'counterparty']]) expect(weightOf(t, set), set.join('+')).toBeLessThan(t.quorum)
  })
  it('register refuses NOT_NEUTRAL for an unaccredited arbiter and stores nothing', async () => {
    const source = new FixtureLedgerSource(hotel2Ledger())
    source.snap.credentials = source.snap.credentials.filter((c) => c.subject !== W.arbiter.address)
    const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [templates.hotel2], policies: [policies.baseline, policies.hotel2] })
    await expect(svc.register(hotel2Engagement(), hotel2Mandate())).rejects.toThrow(/NOT_NEUTRAL: .*ARBITER_NOT_ACCREDITED/)
    expect(svc.engagement(ENG2)).toBeUndefined()
  })
  it('register refuses NOT_NEUTRAL when the arbiter is one of the parties', async () => {
    const source = new FixtureLedgerSource(hotel2Ledger())
    const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [templates.hotel2], policies: [policies.baseline, policies.hotel2] })
    const rec = hotel2Engagement()
    rec.parties = { ...rec.parties, arbiter: rec.parties.counterparty }
    await expect(svc.register(rec, hotel2Mandate())).rejects.toThrow(/NOT_NEUTRAL: .*ARBITER_IS_PARTY/)
  })
  it('once the arbiter credential is gone, a new statement from the arbiter is refused REVOKED and not stored', async () => {
    const source = new FixtureLedgerSource(hotel2Ledger())
    const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [templates.hotel2], policies: [policies.baseline, policies.hotel2] })
    await svc.register(hotel2Engagement(), hotel2Mandate())
    source.snap.credentials = source.snap.credentials.filter((c) => c.subject !== W.arbiter.address)
    const fromArbiter = statement(W.arbiter, { kind: 'ARBITER', type: 'party.issue/1', engagementId: ENG2, subject: { bookingId: 'ATL-60417' }, claim: { note: 'x' } })
    await expect(svc.ingest(ENG2, fromArbiter)).rejects.toThrow(/^REVOKED: ARBITER_NOT_ACCREDITED/)
    expect(svc.statements(ENG2)).toEqual([])
  })
})

describe('Frivolous disputes / griefing', () => {
  it('a dispute with no bond posted does not hold the automatic release', () => {
    const d = decide(releaseInput({ statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin(), dispute('settlement')] }))
    expect(d.failing).toEqual([])
  })
  it('a bonded dispute does hold it (the control for the test above)', () => {
    const d = decide(releaseInput({ statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin(), dispute('settlement')], ledger: hotel2Ledger({ balance: '572', dispute: true }) }))
    expect(d.failing).toContain('L2')
  })
  it('a dispute posted after its window is refused LATE at ingest and never stored', async () => {
    const { svc, source } = await hotel2Service('2026-11-17T11:00:01Z')
    source.snap = hotel2Ledger({ closeTime: '2026-11-17T11:00:01Z', dispute: true, balance: '572' })
    await expect(svc.ingest(ENG2, dispute('settlement', '2026-11-17T11:00:00Z'))).rejects.toThrow(/LATE: party\.dispute\/1/)
    expect(svc.statements(ENG2).filter((s) => s.type === 'party.dispute/1')).toEqual([])
  })
})

describe('Review extortion', () => {
  it('a hostile 1-star review does not block the automatic release', () => {
    const d = decide(releaseInput({ statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin(), hostileReview()] }))
    expect(d.failing).toEqual([])
  })
  it('an agreed settlement signs with a hostile review attached, as it does with a 5-star one', () => {
    const rv = hostileReview()
    const d = decide(hotel2Input({
      stage: 'settle',
      proposedTx: hotel2Close([{ to: hotel, value: '409.94' }, { to: fee, value: '2.06' }, { to: guest, value: '150.00' }], { memos: [memo('eng/basis', 'settle.agreed'), memo('eng/review', rv.id)] }),
      statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin(), rv], ledger: hotel2Ledger({ balance: '562' }),
    }))
    expect(d.failing).toEqual([])
  })
})

describe('Stuck funds', () => {
  it('hotel@2 pre-signs a default for every way the deal can stall, each signed by parties without the co-signer’s final signature', () => {
    const defaults = Object.entries(templates.hotel2.outcomes).filter(([n]) => n.startsWith('default.'))
    expect(defaults.map(([n]) => n)).toEqual(expect.arrayContaining(['default.refund', 'default.release', 'default.noshow']))
    for (const [n, o] of defaults) {
      expect(o.signers.flat(), n).toContain('cosigner')
    }
  })
  it('the automatic release signs once the dispute window has passed, with no party action', () => {
    expect(decide(releaseInput({ ledger: hotel2Ledger({ balance: '562', closeTime: '2026-11-17T11:00:01Z' }) })).failing).toEqual([])
  })
})

describe('Stale pre-signed transactions', () => {
  it('a default pre-signed for another deal’s account is refused', () => {
    const other = closeBatch([{ to: hotel, value: '409.94' }, { to: fee, value: '2.06' }, { to: guest, value: '150' }], { account: W.engHotel.address, tickets: true, memos: [memo('eng/basis', 'default.release')] })
    const d = decide(releaseInput({ proposedTx: other }))
    expect(d.decision).toBe('REFUSE')
    expect(d.failing).toContain('B1')
  })
  it('every close deletes the account last, which removes its unused Tickets with it', () => {
    const tx = buildCloseBatch({
      eng: W.engHotel2.address, currency: 'RLUSD', issuer: W.issuer.address, payouts: [{ to: hotel, value: '1' }], deleteTo: fee,
      tickets: [101, 102, 103, 104], memos: [], fees: { base: 10, inc: 200000 } as never, signatures: 3,
    })
    const raw = (tx.RawTransactions as Array<{ RawTransaction: Record<string, unknown> }>).map((r) => r.RawTransaction.TransactionType)
    expect(raw.at(-1)).toBe('AccountDelete')
    expect(tx.Flags).toBe(TF_ALL_OR_NOTHING)
  })
})

describe('Linkability / privacy', () => {
  const settleWithReviewMemo = (rv: Statement, memoData: string) => decide(hotel2Input({
    stage: 'settle',
    proposedTx: hotel2Close([{ to: hotel, value: '409.94' }, { to: fee, value: '2.06' }, { to: guest, value: '150.00' }], { memos: [memo('eng/basis', 'settle.agreed'), memo('eng/review', memoData)] }),
    statements: [hotel2Confirmation(), checkin('checked_in'), guestCheckin(), rv], ledger: hotel2Ledger({ balance: '562' }),
  }))
  it('a close carries the review as its statement id; the co-signer refuses one that carries the review text (S5)', () => {
    const rv = hostileReview()
    expect(rv.id).toMatch(/^att:[0-9A-F]{64}$/)
    expect(settleWithReviewMemo(rv, rv.id).failing).toEqual([])
    expect(settleWithReviewMemo(rv, String(rv.claim.text)).failing).toEqual(['S5'])
  })
  it('each deal opens on its own account: an outcome for another deal is refused (B1)', () => {
    const other = hotel2Close([{ to: hotel, value: '409.94' }, { to: fee, value: '2.06' }, { to: guest, value: '150.00' }], { memos: [memo('eng/basis', 'settle.agreed')] })
    other.Account = W.engB1.address
    expect(decide(hotel2Input({ stage: 'settle', proposedTx: other, ledger: hotel2Ledger({ balance: '562' }) })).failing).toContain('B1')
  })
})

describe('Issuer actions', () => {
  it('is an accepted risk: the README documents it and promises no protection', () => {
    expect(fs.readFileSync(new URL('README.md', root), 'utf8')).toMatch(/\| Issuer actions \| RLUSD issuer freeze\/clawback applies to engagement balances too\. Document it and don't promise otherwise\. \|/)
  })
})

describe('Reserve economics', () => {
  it('every close removes the trust line before AccountDelete, so the owner reserves come back', () => {
    const tx = buildCloseBatch({
      eng: W.engHotel2.address, currency: 'RLUSD', issuer: W.issuer.address, payouts: [{ to: hotel, value: '1' }], deleteTo: fee,
      seq: 30, lastLedgerSequence: LEDGER_INDEX + 20, memos: [], fees: { base: 10, inc: 200000 } as never, signatures: 3,
    })
    const raw = (tx.RawTransactions as Array<{ RawTransaction: Record<string, unknown> }>).map((r) => r.RawTransaction)
    expect(raw.map((r) => r.TransactionType)).toEqual(['Payment', 'TrustSet', 'AccountDelete'])
    expect(raw[1].LimitAmount).toMatchObject({ value: '0' })
  })
})

describe('matrix coverage', () => {
  it('every row of the README threat table has a describe block in this file and a row in docs/security-matrix.md', () => {
    const readme = fs.readFileSync(new URL('README.md', root), 'utf8')
    const section = readme.slice(readme.indexOf('## 10. Security and threat model'), readme.indexOf('## 11.'))
    const threats = [...section.matchAll(/^\| ([^|]+?) \| /gm)].map((m) => m[1]).filter((t) => t !== 'Threat' && !t.startsWith('---'))
    expect(threats.length).toBe(10)
    const self = fs.readFileSync(new URL(import.meta.url), 'utf8')
    const doc = fs.readFileSync(new URL('docs/security-matrix.md', root), 'utf8')
    for (const t of threats) {
      expect(self, t).toContain(`describe('${t}'`)
      expect(doc, t).toContain(`| ${t} |`)
    }
  })
})
