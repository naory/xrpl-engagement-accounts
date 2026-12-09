// job-escrow@1 intake and timeouts. A fail opens the ruling case and blocks both automatic paths.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { localSigner, signStatement, type Statement, type Template } from '@eng/core'
import { CosignerService, FixtureLedgerSource } from '@eng/cosigner'
import { arbiterAccreditation, closeBatch, memo, wallet, LEDGER_INDEX, W } from '../../policy/test/fixtures.ts'
import type { EngagementRecord, LedgerSnapshot, PolicyDoc } from '@eng/policy'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(rel: string): T => JSON.parse(fs.readFileSync(new URL(rel, root), 'utf8')) as T
const template = readJson<Template>('templates/job-escrow@1.json')
const policy = readJson<PolicyDoc>('policies/job-escrow@1.0.0.json')
const baseline12 = readJson<PolicyDoc>('policies/baseline@1.2.0.json')
const verifier = wallet('job-escrow-verifier')
const stranger = wallet('job-escrow-stranger')
const eng = wallet('job-escrow-service-account')
const ENG = 'eng_job_escrow_service'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'

function record(): EngagementRecord {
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
    trust: { 'arbiter.accreditor': W.accreditor.address, 'rlusd.issuer': W.issuer.address },
  }
}

function snap(closeTime: string): LedgerSnapshot {
  return {
    index: LEDGER_INDEX,
    hash: 'A'.repeat(64),
    closeTime,
    baseFeeDrops: '10',
    reserveIncDrops: '200000',
    accounts: {
      [eng.address]: {
        exists: true, masterDisabled: true, regularKey: null, sequence: 40,
        ownerObjects: { trustlines: 1, signerList: true, tickets: [], other: 0 },
      },
    },
    balances: { [eng.address]: { RLUSD: '2.00' } },
    credentials: [
      arbiterAccreditation(),
      { issuer: W.accreditor.address, subject: verifier.address, type: 'ENG/ATTESTER/INSPECTION', accepted: true, expiration: INSPECT_BY },
    ],
    history: {},
  }
}

function mandate(): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'party.mandate/1', engagementId: ENG,
    subject: { mandateId: 'mnd_job' }, claim: { maximum: '2.00', payee: W.atlas.address },
    observedAt: OPEN, issuedAt: OPEN, nonce: 'job-mandate',
    attester: { account: W.dana.address, kind: 'PRINCIPAL' },
  }, W.dana)
}

function certificate(signer: { address: string; publicKey: string; privateKey: string }, result: string, at: string, nonce: string): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'inspection.certificate/1', engagementId: ENG,
    subject: { item: 'job-1' }, claim: { result },
    observedAt: at, issuedAt: at, nonce,
    attester: { account: signer.address, kind: 'INSPECTION' },
  }, signer as never)
}

function ruling(at: string): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'party.ruling/1', engagementId: ENG,
    subject: { item: 'job-1' }, claim: { outcome: 'refund' },
    observedAt: at, issuedAt: at, nonce: 'job-ruling',
    attester: { account: W.arbiter.address, kind: 'ARBITER' },
  }, W.arbiter)
}

async function setup(closeTime: string) {
  const source = new FixtureLedgerSource(snap(closeTime))
  const svc = new CosignerService({
    signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
  })
  await svc.register(record(), mandate())
  return { svc, source }
}

const releaseExact = () => closeBatch(
  [{ to: W.atlas.address, value: '1.99' }, { to: W.service.address, value: '0.01' }],
  { account: eng.address, memos: [memo('eng/basis', 'default.release')] },
)

const refundAll = () => closeBatch(
  [{ to: W.dana.address, value: '0', partial: true }],
  { account: eng.address, memos: [memo('eng/basis', 'default.refund')] },
)

describe('job-escrow@1 co-signer', () => {
  it('requires the named verifier and ignores a different Credential type', async () => {
    const source = new FixtureLedgerSource(snap(OPEN))
    const svc = new CosignerService({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
    })
    const missing = record()
    missing.attesters = { verifier: { accounts: [], kind: 'INSPECTION', types: ['inspection.certificate/1'] } }
    await expect(svc.register(missing, mandate())).rejects.toThrow(/INVALID_TERMS: record.attesters.verifier.accounts/)

    const early = snap(OPEN)
    early.credentials.find((c) => c.type === 'ENG/ATTESTER/INSPECTION')!.expiration = '2026-11-10T23:59:59Z'
    const expired = new CosignerService({
      signer: localSigner(W.cosigner), source: new FixtureLedgerSource(early),
      templates: [template], policies: [baseline12, policy],
    })
    await expect(expired.register(record(), mandate())).rejects.toThrow(/INVALID_TERMS: ENG\/ATTESTER\/INSPECTION credential/)
  })

  it('receipts one certificate from the named verifier and refuses the provider and a stranger', async () => {
    const { svc } = await setup('2026-11-02T12:00:00Z')
    await svc.ingest(ENG, certificate(verifier, 'pass', '2026-11-02T11:59:00Z', 'job-pass-1'))
    await expect(svc.ingest(ENG, certificate(verifier, 'pass', '2026-11-02T11:59:30Z', 'job-pass-2'))).rejects.toThrow(/ALREADY_SHIPPED/)

    const other = await setup('2026-11-02T12:00:00Z')
    await expect(other.svc.ingest(ENG, certificate(W.atlas, 'pass', '2026-11-02T11:59:00Z', 'job-provider'))).rejects.toThrow(/SELF_ATTESTED/)
    await expect(other.svc.ingest(ENG, certificate(stranger, 'pass', '2026-11-02T11:59:00Z', 'job-stranger'))).rejects.toThrow(/NOT_A_PARTY/)
  })

  it('refunds when no certificate arrives, and releases when a pass goes undisputed', async () => {
    const quiet = await setup('2026-11-04T00:00:01Z')
    const refund = await quiet.svc.timeouts(ENG)
    expect(refund?.outcome).toBe('default.refund')
    expect(refund?.facts.shipped).toBe(false)

    const passed = await setup('2026-11-02T12:00:00Z')
    await passed.svc.ingest(ENG, certificate(verifier, 'pass', '2026-11-02T11:59:00Z', 'job-pass-release'))
    passed.source.snap = snap('2026-11-11T00:00:01Z')
    const release = await passed.svc.timeouts(ENG)
    expect(release?.outcome).toBe('default.release')
    expect(release?.facts.shipped).toBe(true)
    passed.source.snap.accounts[eng.address].sequence = 40
    const proposed = await passed.svc.proposeTimeout(ENG, 'default.release')
    expect(proposed.decision).toBe('SIGN')
  })

  it('a fail blocks both automatic paths and opens a case the arbiter can rule', async () => {
    const { svc, source } = await setup('2026-11-02T12:00:30Z')
    await svc.ingest(ENG, certificate(verifier, 'fail', '2026-11-02T11:59:00Z', 'job-fail'))
    await svc.ingest(ENG, ruling('2026-11-02T12:00:00Z'))
    expect(svc.statements(ENG).some((s) => s.type === 'party.ruling/1')).toBe(true)
    source.snap = snap('2026-11-04T00:00:01Z')
    expect(await svc.timeouts(ENG)).toBeNull()
    source.snap = snap('2026-11-11T00:00:01Z')
    expect(await svc.timeouts(ENG)).toBeNull()
    const proposed = await svc.proposeTimeout(ENG, 'default.release')
    expect(proposed.decision).toBe('REFUSE')
    expect(proposed.failing).toEqual(['AWAITING_RULING'])
    const refund = await svc.proposeTimeout(ENG, 'default.refund')
    expect(refund.decision).toBe('REFUSE')
    expect(refund.failing).toEqual(['AWAITING_RULING'])

    const verdict = await svc.verifyTimeout(ENG, {
      outcome: 'default.release', tx: releaseExact(), builtAtLedger: LEDGER_INDEX,
      statements: svc.statements(ENG), partyAccount: W.atlas.address,
    })
    expect(verdict).toEqual({ ok: false, check: 5, reason: 'VERIFICATION_FAILED' })
    const refundVerdict = await svc.verifyTimeout(ENG, {
      outcome: 'default.refund', tx: releaseExact(), builtAtLedger: LEDGER_INDEX,
      statements: svc.statements(ENG), partyAccount: W.dana.address,
    })
    expect(refundVerdict).toEqual({ ok: false, check: 5, reason: 'VERIFICATION_FAILED' })
    // The client leaves the receipted fail out of what it shows the arbiter: still no automatic refund.
    source.snap.accounts[eng.address].sequence = 30
    const withheld = await svc.verifyTimeout(ENG, {
      outcome: 'default.refund', tx: refundAll(), builtAtLedger: LEDGER_INDEX,
      statements: svc.statements(ENG).filter((s) => s.type !== 'inspection.certificate/1'), partyAccount: W.dana.address,
    })
    expect(withheld).toEqual({ ok: false, check: 5, reason: 'DELIVERY_PROOF_WITHHELD' })
    const page = await svc.overdue(ENG)
    expect(page?.alert).toBe('RULING_OVERDUE')

    const decided = await svc.decide({ engagementId: ENG, stage: 'default.release', tx: releaseExact() })
    expect(decided.decision).toBe('REFUSE')
    expect(decided.failing).toContain('JL8')
    expect(decided.results.find((r) => r.id === 'JL8')?.reason).toBe('VERIFICATION_FAILED')
  })
})
