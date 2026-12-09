// asset-transfer@1: a registry.transfer/1 releases the price with no holdback. The seller cannot post it.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { signStatement, type Statement, type Template } from '@eng/core'
import { decide, lintPolicy, verifyStatements, type DecideInput, type Decision, type EngagementRecord, type LedgerSnapshot, type PolicyDoc } from '@eng/policy'
import { LEDGER_INDEX, W, closeBatch, fixtureTrust, memo, wallet } from './fixtures.ts'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(p: string): T => JSON.parse(fs.readFileSync(new URL(p, root), 'utf8')) as T
const template = readJson<Template>('templates/asset-transfer@1.json')
const policy = readJson<PolicyDoc>('policies/asset-transfer@1.0.0.json')
const baseline12 = readJson<PolicyDoc>('policies/baseline@1.2.0.json')
const registry = wallet('asset-transfer-registry')
const eng = wallet('asset-transfer-account')
const ENG = 'eng_asset_transfer_fixture'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'
const AFTER_SHIP = '2026-11-04T00:00:01Z'
const AFTER_INSPECT = '2026-11-11T00:00:01Z'

function engagement(): EngagementRecord {
  return {
    engagementId: ENG, template: template.templateId, account: eng.address, asset: 'RLUSD',
    parties: { principal: W.dana.address, counterparty: W.atlas.address, arbiter: W.arbiter.address, cosigner: W.cosigner.address },
    fee: { bps: 50, to: W.service.address }, deleteTo: W.service.address,
    amount: { asset: 'RLUSD', value: '2.00' },
    timers: { open: OPEN, shipBy: SHIP_BY, inspectBy: INSPECT_BY },
    attesters: { registry: { accounts: [registry.address], kind: 'REGISTRY', types: ['registry.transfer/1'] } },
    state: 'OPEN', consumed: [], trust: fixtureTrust([baseline12, policy]),
  }
}

function ledger(closeTime: string, balance = '2.00'): LedgerSnapshot {
  return {
    index: LEDGER_INDEX, hash: 'A'.repeat(64), closeTime, baseFeeDrops: '10', reserveIncDrops: '200000',
    accounts: { [eng.address]: { exists: true, masterDisabled: true, regularKey: null, ownerObjects: { trustlines: 1, signerList: true, tickets: [], other: 0 } } },
    balances: { [eng.address]: { RLUSD: balance } }, credentials: [], history: {},
  }
}

function transfer(signer: { address: string; publicKey: string; privateKey: string }, closeTime: string): Statement {
  const issuedAt = new Date(Date.parse(closeTime) - 60_000).toISOString().replace('.000Z', 'Z')
  return signStatement({
    v: 'eng.att/1', type: 'registry.transfer/1', engagementId: ENG,
    subject: { item: 'asset-1' }, claim: { status: 'transferred' },
    observedAt: issuedAt, issuedAt, nonce: `asset-${signer.address.slice(1, 5)}`,
    attester: { account: signer.address, kind: 'REGISTRY' },
  }, signer as never)
}

const basis = (stage: string) => [memo('eng/basis', stage)]
const refundSweep = () => closeBatch([{ to: W.dana.address, value: '0', partial: true }], { account: eng.address, memos: basis('default.refund') })
const releaseExact = () => closeBatch(
  [{ to: W.atlas.address, value: '1.99' }, { to: W.service.address, value: '0.01' }],
  { account: eng.address, memos: basis('default.release') },
)
function input(over: Partial<DecideInput> = {}): DecideInput {
  return {
    stage: 'default.refund', proposedTx: refundSweep(), engagement: engagement(), template,
    layers: [baseline12, policy], mandate: null, statements: [], ledger: ledger(AFTER_SHIP), inflight: [], ...over,
  }
}
const reasons = (d: Decision) => d.results.filter((r) => r.result === 'fail' || r.result === 'error').map((r) => r.reason)

describe('asset-transfer@1 policy', () => {
  it('lints, keeps the marketplace weights, and holds nothing back', () => {
    expect(lintPolicy(policy, template)).toEqual([])
    expect(template.quorum).toBe(7)
    expect(template.signing).toBe('live')
    expect(template.deliveryProof).toEqual({ attester: 'registry', statementType: 'registry.transfer/1', credentialType: 'ENG/ATTESTER/REGISTRY' })
    expect(template.deliveryProof).not.toHaveProperty('passField')
    expect(template.description).toContain('no holdback')
  })

  it('refuses an early refund and signs it when the registry has not recorded a transfer', () => {
    const early = decide(input({ ledger: ledger('2026-11-03T23:59:59Z') }))
    expect(early.decision).toBe('REFUSE')
    expect(reasons(early)).toContain('NOT_DUE')
    const due = decide(input())
    expect(due.decision).toBe('SIGN')
  })

  it('a registry transfer blocks the refund and releases the price less the fee', () => {
    const blocked = decide(input({ statements: [transfer(registry, AFTER_SHIP)] }))
    expect(blocked.decision).toBe('REFUSE')
    expect(reasons(blocked)).toContain('TRANSFERRED')

    const released = decide(input({
      stage: 'default.release', proposedTx: releaseExact(),
      statements: [transfer(registry, AFTER_INSPECT)], ledger: ledger(AFTER_INSPECT),
    }))
    expect(released.failing).toEqual([])
    expect(released.decision).toBe('SIGN')
  })

  it('a transfer observed more than 6h before receipt is STALE', () => {
    const observed = '2026-11-02T00:00:00Z'
    const s = signStatement({
      v: 'eng.att/1', type: 'registry.transfer/1', engagementId: ENG,
      subject: { item: 'asset-1' }, claim: { status: 'transferred' },
      observedAt: observed, issuedAt: observed, nonce: 'asset-lag',
      attester: { account: registry.address, kind: 'REGISTRY' },
    }, registry)
    const windows = { 'registry.transfer/1': 'shipBy' }
    const judge = (received: string) => verifyStatements(
      [s], engagement(), ledger(received),
      new Map([[s.id, { receivedAt: received, attesterIsParty: false }]]),
      windows,
    )
    expect(judge('2026-11-02T06:00:01Z').rejected.map((r) => r.code)).toContain('STALE')
    expect(judge('2026-11-02T05:59:59Z').rejected).toEqual([])
  })

  it('a statement signed by the seller is not a transfer', () => {
    const seller = decide(input({
      stage: 'default.release', proposedTx: releaseExact(),
      statements: [transfer(W.atlas, AFTER_INSPECT)], ledger: ledger(AFTER_INSPECT),
    }))
    expect(seller.decision).toBe('REFUSE')
    expect(reasons(seller)).toContain('NOT_TRANSFERRED')
  })
})
