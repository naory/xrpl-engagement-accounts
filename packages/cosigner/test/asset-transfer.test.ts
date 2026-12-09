// asset-transfer@1: the registry records the transfer. The seller is refused.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { localSigner, signStatement, type Statement, type Template } from '@eng/core'
import { CosignerService, FixtureLedgerSource } from '@eng/cosigner'
import { arbiterAccreditation, wallet, LEDGER_INDEX, W } from '../../policy/test/fixtures.ts'
import type { EngagementRecord, LedgerSnapshot, PolicyDoc } from '@eng/policy'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(rel: string): T => JSON.parse(fs.readFileSync(new URL(rel, root), 'utf8')) as T
const template = readJson<Template>('templates/asset-transfer@1.json')
const policy = readJson<PolicyDoc>('policies/asset-transfer@1.0.0.json')
const baseline12 = readJson<PolicyDoc>('policies/baseline@1.2.0.json')
const registry = wallet('asset-transfer-service-registry')
const eng = wallet('asset-transfer-service-account')
const ENG = 'eng_asset_transfer_service'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'

function record(): EngagementRecord {
  return {
    engagementId: ENG, template: template.templateId, account: eng.address, asset: 'RLUSD',
    parties: { principal: W.dana.address, counterparty: W.atlas.address, arbiter: W.arbiter.address, cosigner: W.cosigner.address },
    fee: { bps: 50, to: W.service.address }, deleteTo: W.service.address,
    amount: { asset: 'RLUSD', value: '2.00' },
    timers: { open: OPEN, shipBy: SHIP_BY, inspectBy: INSPECT_BY },
    attesters: { registry: { accounts: [registry.address], kind: 'REGISTRY', types: ['registry.transfer/1'] } },
    state: 'OPEN', consumed: [],
    trust: { 'arbiter.accreditor': W.accreditor.address, 'rlusd.issuer': W.issuer.address },
  }
}

function snap(closeTime: string): LedgerSnapshot {
  return {
    index: LEDGER_INDEX, hash: 'B'.repeat(64), closeTime, baseFeeDrops: '10', reserveIncDrops: '200000',
    accounts: { [eng.address]: { exists: true, masterDisabled: true, regularKey: null, sequence: 40, ownerObjects: { trustlines: 1, signerList: true, tickets: [], other: 0 } } },
    balances: { [eng.address]: { RLUSD: '2.00' } },
    credentials: [arbiterAccreditation()],
    history: {},
  }
}

function mandate(): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'party.mandate/1', engagementId: ENG,
    subject: { mandateId: 'mnd_asset' }, claim: { maximum: '2.00', payee: W.atlas.address },
    observedAt: OPEN, issuedAt: OPEN, nonce: 'asset-mandate',
    attester: { account: W.dana.address, kind: 'PRINCIPAL' },
  }, W.dana)
}

function transfer(signer: { address: string; publicKey: string; privateKey: string }, at: string, nonce: string): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'registry.transfer/1', engagementId: ENG,
    subject: { item: 'asset-1' }, claim: { status: 'transferred' },
    observedAt: at, issuedAt: at, nonce,
    attester: { account: signer.address, kind: 'REGISTRY' },
  }, signer as never)
}

async function setup(closeTime: string) {
  const source = new FixtureLedgerSource(snap(closeTime))
  const svc = new CosignerService({ signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy] })
  await svc.register(record(), mandate())
  return { svc, source }
}

describe('asset-transfer@1 co-signer', () => {
  it('refuses a transfer signed by the seller or by someone who was not named', async () => {
    const { svc } = await setup('2026-11-02T12:00:00Z')
    await expect(svc.ingest(ENG, transfer(W.atlas, '2026-11-02T11:59:00Z', 'asset-seller'))).rejects.toThrow(/SELF_ATTESTED/)
    await expect(svc.ingest(ENG, transfer(wallet('asset-stranger'), '2026-11-02T11:59:00Z', 'asset-stranger'))).rejects.toThrow(/NOT_A_PARTY/)
    await svc.ingest(ENG, transfer(registry, '2026-11-02T11:59:00Z', 'asset-ok'))
    await expect(svc.ingest(ENG, transfer(registry, '2026-11-02T11:59:30Z', 'asset-2'))).rejects.toThrow(/ALREADY_SHIPPED/)
  })

  it('refuses the seller listed as the registry, and a seller key set as the registry RegularKey', async () => {
    const listed = record()
    listed.attesters = { registry: { accounts: [W.atlas.address], kind: 'REGISTRY', types: ['registry.transfer/1'] } }
    const listedSvc = new CosignerService({
      signer: localSigner(W.cosigner), source: new FixtureLedgerSource(snap(OPEN)),
      templates: [template], policies: [baseline12, policy],
    })
    await listedSvc.register(listed, mandate())
    await expect(listedSvc.ingest(ENG, transfer(W.atlas, '2026-11-01T00:00:30Z', 'asset-listed-seller'))).rejects.toThrow(/SELF_ATTESTED/)

    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    source.snap.accounts[registry.address] = { exists: true, masterDisabled: false, regularKey: W.atlas.address }
    const svc = new CosignerService({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
    })
    await svc.register(record(), mandate())
    const posed = signStatement({
      v: 'eng.att/1', type: 'registry.transfer/1', engagementId: ENG,
      subject: { item: 'asset-1' }, claim: { status: 'transferred' },
      observedAt: '2026-11-02T11:59:00Z', issuedAt: '2026-11-02T11:59:00Z', nonce: 'asset-regular-key',
      attester: { account: registry.address, kind: 'REGISTRY' },
    }, W.atlas)
    await expect(svc.ingest(ENG, posed)).rejects.toThrow(/SELF_ATTESTED/)
  })

  // Anyone can point a RegularKey at any address, so a party's RegularKey says nothing about who signed.
  it('accepts the registry master key when the buyer points its RegularKey at the registry', async () => {
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    source.snap.accounts[W.dana.address] = { exists: true, masterDisabled: false, regularKey: registry.address }
    const svc = new CosignerService({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
    })
    await svc.register(record(), mandate())
    await svc.ingest(ENG, transfer(registry, '2026-11-02T11:59:00Z', 'asset-master-squatted'))
  })

  it('accepts the registry clerk key when the buyer points its RegularKey at that clerk', async () => {
    const clerk = wallet('asset-registry-clerk')
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    source.snap.accounts[registry.address] = { exists: true, masterDisabled: false, regularKey: clerk.address }
    source.snap.accounts[W.dana.address] = { exists: true, masterDisabled: false, regularKey: clerk.address }
    const svc = new CosignerService({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
    })
    await svc.register(record(), mandate())
    const posed = signStatement({
      v: 'eng.att/1', type: 'registry.transfer/1', engagementId: ENG,
      subject: { item: 'asset-1' }, claim: { status: 'transferred' },
      observedAt: '2026-11-02T11:59:00Z', issuedAt: '2026-11-02T11:59:00Z', nonce: 'asset-clerk',
      attester: { account: registry.address, kind: 'REGISTRY' },
    }, clerk)
    await svc.ingest(ENG, posed)
  })

  it('accepts a registry master-key statement while a different RegularKey is installed', async () => {
    const clerk = wallet('asset-registry-other-key')
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    source.snap.accounts[registry.address] = { exists: true, masterDisabled: false, regularKey: clerk.address }
    const svc = new CosignerService({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy],
    })
    await svc.register(record(), mandate())
    await svc.ingest(ENG, transfer(registry, '2026-11-02T11:59:00Z', 'asset-master'))
  })

  it('refunds when the registry stays silent, and releases after a recorded transfer', async () => {
    const quiet = await setup('2026-11-04T00:00:01Z')
    expect((await quiet.svc.timeouts(ENG))?.outcome).toBe('default.refund')

    const moved = await setup('2026-11-02T12:00:00Z')
    await moved.svc.ingest(ENG, transfer(registry, '2026-11-02T11:59:00Z', 'asset-release'))
    moved.source.snap = snap('2026-11-11T00:00:01Z')
    const release = await moved.svc.timeouts(ENG)
    expect(release?.outcome).toBe('default.release')
    expect(release?.facts.shipped).toBe(true)
  })
})
