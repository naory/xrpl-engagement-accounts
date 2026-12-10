// deliveryProof is read from the template. A courier slot and shipping.delivered/1 stand in for
// shipping / shipping.shipped/1. The marketplace policy still looks for shipping.shipped/1, so the
// arbiter cases keep that statement too and only retarget the proof the engine checks.
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { loadAttesterRegistry, localSigner, signStatement, type AttesterRegistry, type Statement, type Template } from '@eng/core'
import { REGISTRY } from '@eng/policy'
import { CosignerService, FixtureLedgerSource } from '@eng/cosigner'
import { arbiterAccreditation, wallet, LEDGER_INDEX, W } from '../../policy/test/fixtures.ts'
import type { EngagementRecord, LedgerSnapshot, PolicyDoc } from '@eng/policy'

const root = new URL('../../../', import.meta.url)
const readJson = <T>(rel: string): T => JSON.parse(fs.readFileSync(new URL(rel, root), 'utf8')) as T
const shipped = readJson<Template>('templates/marketplace-escrow@1.json')
const policy = readJson<PolicyDoc>('policies/marketplace-escrow@1.1.0.json')
const baseline12 = readJson<PolicyDoc>('policies/baseline@1.2.0.json')

const carrier = wallet('delivery-proof-carrier')
const courier = wallet('delivery-proof-courier')
const stranger = wallet('delivery-proof-stranger')
const eng = wallet('delivery-proof-account')
const ENG = 'eng_delivery_proof'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'
const PROOF = { attester: 'courier', statementType: 'shipping.delivered/1', credentialType: 'ENG/ATTESTER/COURIER' }

function courierTemplate(windows: Record<string, string>): Template {
  const t = structuredClone(shipped)
  t.deliveryProof = { ...PROOF }
  t.attestationWindows = windows
  return t
}

function record(attesters: EngagementRecord['attesters']): EngagementRecord {
  return {
    engagementId: ENG,
    template: shipped.templateId,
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
    attesters,
    state: 'OPEN',
    consumed: [],
    trust: { 'arbiter.accreditor': W.accreditor.address, 'rlusd.issuer': W.issuer.address },
  }
}

const courierRegistry = (): AttesterRegistry => loadAttesterRegistry(fileURLToPath(new URL('./fixtures/courier-attesters/', import.meta.url)), {
  statementTypes: Object.keys(REGISTRY),
  selfAttest: Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest])),
})

const courierTerms = { accounts: [courier.address], kind: 'COURIER', types: ['shipping.delivered/1'] }
const carrierTerms = { accounts: [carrier.address], kind: 'SHIPPING', types: ['shipping.shipped/1'] }

function snap(closeTime: string, extra: LedgerSnapshot['credentials'] = []): LedgerSnapshot {
  return {
    index: LEDGER_INDEX,
    hash: 'E'.repeat(64),
    closeTime,
    baseFeeDrops: '10',
    reserveIncDrops: '200000',
    accounts: {
      [eng.address]: {
        exists: true, masterDisabled: true, regularKey: null, sequence: 40,
        ownerObjects: { trustlines: 1, signerList: true, tickets: Array.from({ length: 16 }, (_, i) => 101 + i), other: 0 },
      },
    },
    balances: { [eng.address]: { RLUSD: '2.00' } },
    credentials: [
      arbiterAccreditation(),
      { issuer: W.accreditor.address, subject: courier.address, type: 'ENG/ATTESTER/COURIER', accepted: true, expiration: INSPECT_BY },
      ...extra,
    ],
    history: {},
  }
}

function mandate(): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'party.mandate/1', engagementId: ENG,
    subject: { mandateId: 'mnd_delivery' },
    claim: { maximum: '2.00', payee: W.atlas.address },
    observedAt: OPEN, issuedAt: OPEN, nonce: 'dp-mandate',
    attester: { account: W.dana.address, kind: 'PRINCIPAL' },
  }, W.dana)
}

function stmt(signer: { address: string; publicKey: string; privateKey: string }, type: string, at: string, nonce: string, account = signer.address): Statement {
  return signStatement({
    v: 'eng.att/1', type, engagementId: ENG,
    subject: { item: 'sku-1' }, claim: { status: 'handed' },
    observedAt: at, issuedAt: at, nonce,
    attester: { account, kind: 'COURIER' },
  }, signer as never)
}

function service(template: Template, closeTime: string, creds?: LedgerSnapshot['credentials']) {
  const source = new FixtureLedgerSource(snap(closeTime, creds))
  const svc = new CosignerService({
    signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline12, policy], attesters: courierRegistry(),
  })
  return { svc, source }
}

describe('deliveryProof is read from the template', () => {
  const proofOnly = () => courierTemplate({ 'shipping.delivered/1': 'shipBy', 'party.dispute/1': 'inspectBy' })

  it('refuses a ship template that declares no deliveryProof', async () => {
    const bare = structuredClone(shipped)
    delete bare.deliveryProof
    const { svc } = service(bare, OPEN)
    await expect(svc.register(record({ shipping: carrierTerms }), mandate())).rejects.toThrow(/INVALID_TERMS: the template has shipBy and inspectBy but declares no deliveryProof/)
  })

  it('requires the declared slot and the declared Credential type', async () => {
    const { svc } = service(proofOnly(), OPEN)
    const missing = record({ courier: { accounts: [], kind: 'COURIER', types: ['shipping.delivered/1'] } })
    await expect(svc.register(missing, mandate())).rejects.toThrow(/INVALID_TERMS: record.attesters.courier.accounts/)

    const early = snap(OPEN)
    const cred = early.credentials.find((c) => c.type === 'ENG/ATTESTER/COURIER')!
    cred.expiration = '2026-11-10T23:59:59Z'
    const expired = new CosignerService({
      signer: localSigner(W.cosigner), source: new FixtureLedgerSource(early),
      templates: [proofOnly()], policies: [baseline12, policy], attesters: courierRegistry(),
    })
    await expect(expired.register(record({ courier: courierTerms }), mandate())).rejects.toThrow(/INVALID_TERMS: ENG\/ATTESTER\/COURIER credential/)

    // A shipping Credential on the same account is not the declared type, so its expiry is ignored.
    const shippingCred = snap(OPEN, [
      { issuer: W.accreditor.address, subject: courier.address, type: 'ENG/ATTESTER/SHIPPING', accepted: true, expiration: '2026-11-01T00:00:01Z' },
    ])
    const ignored = new CosignerService({
      signer: localSigner(W.cosigner), source: new FixtureLedgerSource(shippingCred),
      templates: [proofOnly()], policies: [baseline12, policy], attesters: courierRegistry(),
    })
    await expect(ignored.register(record({ courier: courierTerms }), mandate())).resolves.toMatchObject({ ok: true })
  })

  it('receipts the declared type once, after open, and does not treat shipping.shipped/1 as that proof', async () => {
    const early = service(proofOnly(), '2026-10-31T23:00:00Z')
    await early.svc.register(record({ courier: courierTerms, shipping: carrierTerms }), mandate())
    await expect(early.svc.ingest(ENG, stmt(courier, 'shipping.delivered/1', '2026-10-31T22:59:00Z', 'dp-early'))).rejects.toThrow(/TOO_EARLY/)

    const { svc } = service(proofOnly(), '2026-11-02T12:00:00Z')
    await svc.register(record({ courier: courierTerms, shipping: carrierTerms }), mandate())
    await svc.ingest(ENG, stmt(courier, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-1'))
    await expect(svc.ingest(ENG, stmt(courier, 'shipping.delivered/1', '2026-11-02T11:59:30Z', 'dp-2'))).rejects.toThrow(/ALREADY_SHIPPED/)
    await expect(svc.ingest(ENG, stmt(courier, 'shipping.shipped/1', '2026-11-02T11:59:00Z', 'dp-ship'))).rejects.toThrow(/TYPE_NOT_ALLOWED/)

    const seller = service(proofOnly(), '2026-11-02T12:00:00Z')
    await seller.svc.register(record({ courier: courierTerms }), mandate())
    await expect(seller.svc.ingest(ENG, stmt(W.atlas, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-seller'))).rejects.toThrow(/SELF_ATTESTED/)
  })

  it('a timeout counts only the declared statement as delivered', async () => {
    const decoy = service(proofOnly(), '2026-11-02T12:00:00Z')
    await decoy.svc.register(record({ courier: courierTerms, shipping: carrierTerms }), mandate())
    await decoy.svc.ingest(ENG, stmt(carrier, 'shipping.shipped/1', '2026-11-02T11:59:00Z', 'dp-decoy-ship'))
    decoy.source.snap = snap('2026-11-11T00:00:01Z')
    const refund = await decoy.svc.timeouts(ENG)
    expect(refund?.outcome).toBe('default.refund')
    expect(refund?.facts.shipped).toBe(false)

    const proved = service(proofOnly(), '2026-11-02T12:00:00Z')
    await proved.svc.register(record({ courier: courierTerms }), mandate())
    await proved.svc.ingest(ENG, stmt(courier, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-proved'))
    proved.source.snap = snap('2026-11-11T00:00:01Z')
    const release = await proved.svc.timeouts(ENG)
    expect(release?.outcome).toBe('default.release')
    expect(release?.facts.shipped).toBe(true)
  })

  it('arbiter check 5 verifies the declared type against the declared slot', async () => {
    const both = courierTemplate({
      'shipping.shipped/1': 'shipBy',
      'shipping.delivered/1': 'shipBy',
      'party.dispute/1': 'inspectBy',
    })
    const { svc, source } = service(both, '2026-11-02T12:00:00Z')
    await svc.register(record({ courier: courierTerms, shipping: carrierTerms }), mandate())
    await svc.ingest(ENG, stmt(carrier, 'shipping.shipped/1', '2026-11-02T11:59:00Z', 'dp-arb-ship'))
    await svc.ingest(ENG, stmt(courier, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-arb-hand'))
    source.snap = snap('2026-11-11T00:00:01Z')
    const proposed = await svc.proposeTimeout(ENG, 'default.release')
    expect(proposed.decision).toBe('SIGN')
    const tx = proposed.proposal!.txJson
    const builtAtLedger = proposed.proposal!.builtAtLedger
    const check = (statements: Statement[]) => svc.verifyTimeout(ENG, {
      outcome: 'default.release', tx, builtAtLedger, statements, partyAccount: W.atlas.address,
    })
    expect(await check(svc.statements(ENG))).toEqual({ ok: true })

    const forged = stmt(stranger, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-arb-forged')
    const refused = await check([...svc.statements(ENG), forged])
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.check).toBe(5)

    const mismatched = stmt(stranger, 'shipping.delivered/1', '2026-11-02T11:59:00Z', 'dp-arb-mismatch', courier.address)
    const wrongKey = await check([...svc.statements(ENG), mismatched])
    expect(wrongKey.ok).toBe(false)
    if (!wrongKey.ok) expect(wrongKey.check).toBe(5)

    // A forged shipping.shipped/1 is the policy's type, not this template's proof, so check 5 does not fire.
    const oldType = stmt(stranger, 'shipping.shipped/1', '2026-11-02T11:59:00Z', 'dp-arb-old')
    expect(await check([...svc.statements(ENG), oldType])).toEqual({ ok: true })
  })
})
