// job-escrow@1: one certificate, pass releases, fail blocks release and does not refund.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { signStatement, type Statement, type Template } from '@eng/core'
import { decide, lintPolicy, type DecideInput, type Decision, type EngagementRecord, type LedgerSnapshot, type PolicyDoc } from '@eng/policy'
import { LEDGER_INDEX, W, closeBatch, fixtureTrust, memo, wallet } from './fixtures.ts'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(p: string): T => JSON.parse(fs.readFileSync(new URL(p, root), 'utf8')) as T
const template = readJson<Template>('templates/job-escrow@1.json')
const policy = readJson<PolicyDoc>('policies/job-escrow@1.0.0.json')
const baseline12 = readJson<PolicyDoc>('policies/baseline@1.2.0.json')
const verifier = wallet('job-escrow-verifier')
const eng = wallet('job-escrow-account')
const ENG = 'eng_job_escrow_fixture'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'
const AFTER_SHIP = '2026-11-04T00:00:01Z'
const AFTER_INSPECT = '2026-11-11T00:00:01Z'

function engagement(): EngagementRecord {
  return {
    engagementId: ENG,
    template: template.templateId,
    account: eng.address,
    asset: 'RLUSD',
    parties: {
      principal: W.dana.address,
      counterparty: W.atlas.address,
      arbiter: W.arbiter.address,
      cosigner: W.cosigner.address,
    },
    fee: { bps: 50, to: W.service.address },
    deleteTo: W.service.address,
    amount: { asset: 'RLUSD', value: '2.00' },
    timers: { open: OPEN, shipBy: SHIP_BY, inspectBy: INSPECT_BY },
    attesters: { verifier: { accounts: [verifier.address], kind: 'INSPECTION', types: ['inspection.certificate/1'] } },
    state: 'OPEN',
    consumed: [],
    trust: fixtureTrust([baseline12, policy]),
  }
}

function ledger(closeTime: string, balance = '2.00'): LedgerSnapshot {
  return {
    index: LEDGER_INDEX,
    hash: 'E'.repeat(64),
    closeTime,
    baseFeeDrops: '10',
    reserveIncDrops: '200000',
    accounts: {
      [eng.address]: {
        exists: true, masterDisabled: true, regularKey: null,
        ownerObjects: { trustlines: 1, signerList: true, tickets: [], other: 0 },
      },
    },
    balances: { [eng.address]: { RLUSD: balance } },
    credentials: [],
    history: {},
  }
}

function certificate(result: 'pass' | 'fail', closeTime: string): Statement {
  const issuedAt = new Date(Date.parse(closeTime) - 60_000).toISOString().replace('.000Z', 'Z')
  return signStatement({
    v: 'eng.att/1', type: 'inspection.certificate/1', engagementId: ENG,
    subject: { item: 'job-1' }, claim: { result },
    observedAt: issuedAt, issuedAt, nonce: `job-cert-${result}`,
    attester: { account: verifier.address, kind: 'INSPECTION' },
  }, verifier)
}

const basis = (stage: string) => [memo('eng/basis', stage)]
const refundSweep = () => closeBatch([{ to: W.dana.address, value: '0', partial: true }], { account: eng.address, memos: basis('default.refund') })
const releaseExact = () => closeBatch(
  [{ to: W.atlas.address, value: '1.99' }, { to: W.service.address, value: '0.01' }],
  { account: eng.address, memos: basis('default.release') },
)

function input(over: Partial<DecideInput> = {}): DecideInput {
  return {
    stage: 'default.refund',
    proposedTx: refundSweep(),
    engagement: engagement(),
    template,
    layers: [baseline12, policy],
    mandate: null,
    statements: [],
    ledger: ledger(AFTER_SHIP),
    inflight: [],
    ...over,
  }
}

const reasons = (d: Decision) => d.results.filter((r) => r.result === 'fail' || r.result === 'error').map((r) => r.reason)

describe('job-escrow@1 policy', () => {
  it('lints and keeps the marketplace windows, weights and zero Tickets', () => {
    expect(lintPolicy(policy, template)).toEqual([])
    expect(template.roles.principal.weight).toBe(3)
    expect(template.roles.counterparty.weight).toBe(3)
    expect(template.roles.arbiter.weight).toBe(4)
    expect(template.roles.cosigner.weight).toBe(2)
    expect(template.quorum).toBe(7)
    expect(template.signing).toBe('live')
    expect(template.deliveryProof).toEqual({
      attester: 'verifier', statementType: 'inspection.certificate/1', credentialType: 'ENG/ATTESTER/INSPECTION',
      passField: 'result', passValue: 'pass', onFail: 'dispute',
    })
    expect(policy.params!.minShipWindow).toBe('86400s')
    expect(policy.params!.minInspectGap).toBe('604800s')
  })

  it('refuses an early refund and signs the sweep when nothing was certified', () => {
    const early = decide(input({ ledger: ledger('2026-11-03T23:59:59Z') }))
    expect(early.decision).toBe('REFUSE')
    expect(reasons(early)).toContain('NOT_DUE')

    const due = decide(input())
    expect(due.decision).toBe('SIGN')
    expect(due.failing).toEqual([])
  })

  it('a certificate of either result blocks the never-delivered refund', () => {
    for (const result of ['pass', 'fail'] as const) {
      const d = decide(input({ statements: [certificate(result, AFTER_SHIP)] }))
      expect(d.decision).toBe('REFUSE')
      expect(reasons(d)).toContain('DELIVERED')
    }
  })

  it('signs a release after a pass and refuses a fail with VERIFICATION_FAILED', () => {
    const passed = decide(input({
      stage: 'default.release',
      proposedTx: releaseExact(),
      statements: [certificate('pass', AFTER_INSPECT)],
      ledger: ledger(AFTER_INSPECT),
    }))
    expect(passed.failing).toEqual([])
    expect(passed.decision).toBe('SIGN')

    const failed = decide(input({
      stage: 'default.release',
      proposedTx: releaseExact(),
      statements: [certificate('fail', AFTER_INSPECT)],
      ledger: ledger(AFTER_INSPECT),
    }))
    expect(failed.decision).toBe('REFUSE')
    expect(reasons(failed)).toContain('VERIFICATION_FAILED')
    expect(reasons(failed)).not.toContain('NOT_DELIVERED')
  })

  it('refuses a release when nothing was certified', () => {
    const none = decide(input({
      stage: 'default.release',
      proposedTx: releaseExact(),
      ledger: ledger(AFTER_INSPECT),
    }))
    expect(none.decision).toBe('REFUSE')
    expect(reasons(none)).toContain('NOT_DELIVERED')
  })
})
