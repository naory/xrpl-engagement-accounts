// Runtime attester registry: the validator and the co-signer and the arbiter agree,
// and each register/ingest rule has a case.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  attesterSlotAllowsParty, checkAttesterStatement, documentHash, loadAttesterRegistry, localSigner, signStatement, validateTemplate,
  type AttesterRegistry, type AttesterSlot, type Statement, type Template,
} from '@eng/core'
import { CosignerService, FixtureLedgerSource, MemoryStateStore } from '@eng/cosigner'
import { verifyArbiterTimeout } from '../src/timeout-arbiter.ts'
import { REGISTRY, verifyStatements, type EngagementRecord, type LedgerSnapshot, type PolicyDoc } from '@eng/policy'
import { arbiterAccreditation, b1Approval, b1Engagement, b1Ledger, b1Mandate, closeBatch, fixtureTrust, memo, policies, templates, wallet, LEDGER_INDEX, W } from '../../policy/test/fixtures.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const readJson = <T>(rel: string): T => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as T
const template = readJson<Template>('templates/marketplace-escrow@1.json')
const policy = readJson<PolicyDoc>('policies/marketplace-escrow@1.1.0.json')
const baseline = readJson<PolicyDoc>('policies/baseline@1.2.0.json')
const statementTypes = Object.keys(REGISTRY)
const selfAttest = Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest]))
const shipped = loadAttesterRegistry(path.join(root, 'attesters'), { statementTypes, selfAttest })

const carrier = wallet('attester-registry-carrier')
const other = wallet('attester-registry-other')
const clerk = wallet('attester-registry-clerk')
const eng = wallet('attester-registry-account')
const ENG = 'eng_attester_registry'
const OPEN = '2026-11-01T00:00:00Z'
const SHIP_BY = '2026-11-04T00:00:00Z'
const INSPECT_BY = '2026-11-11T00:00:00Z'

function record(over: Partial<EngagementRecord> = {}): EngagementRecord {
  return {
    engagementId: ENG, template: template.templateId, account: eng.address, asset: 'RLUSD',
    parties: { principal: W.dana.address, counterparty: W.atlas.address, arbiter: W.arbiter.address, cosigner: W.cosigner.address },
    fee: { bps: 50, to: W.service.address }, deleteTo: W.service.address,
    amount: { asset: 'RLUSD', value: '2.00' },
    timers: { open: OPEN, shipBy: SHIP_BY, inspectBy: INSPECT_BY },
    attesters: { shipping: { accounts: [carrier.address], kind: 'SHIPPING', types: ['shipping.shipped/1'] } },
    state: 'OPEN', consumed: [], trust: fixtureTrust([baseline, policy]), ...over,
  }
}

function snap(closeTime: string, extra: Partial<LedgerSnapshot> = {}): LedgerSnapshot {
  return {
    index: LEDGER_INDEX, hash: 'A'.repeat(64), closeTime, baseFeeDrops: '10', reserveIncDrops: '200000',
    accounts: {
      [eng.address]: { exists: true, masterDisabled: true, regularKey: null, sequence: 40, ownerObjects: { trustlines: 1, signerList: true, tickets: [], other: 0 } },
      ...(extra.accounts ?? {}),
    },
    balances: { [eng.address]: { RLUSD: '2.00' } },
    credentials: [arbiterAccreditation(), ...(extra.credentials ?? [])],
    history: {},
  }
}

function mandate(id = ENG): Statement {
  return signStatement({
    v: 'eng.att/1', type: 'party.mandate/1', engagementId: id,
    subject: { mandateId: 'mnd_att' }, claim: { maximum: '2.00', payee: W.atlas.address },
    observedAt: OPEN, issuedAt: OPEN, nonce: `mandate-${id}`,
    attester: { account: W.dana.address, kind: 'PRINCIPAL' },
  }, W.dana)
}

function ship(signer: { address: string; publicKey: string; privateKey: string }, nonce: string, account = signer.address, type = 'shipping.shipped/1'): Statement {
  return signStatement({
    v: 'eng.att/1', type, engagementId: ENG, subject: { item: 'sku-1' }, claim: { status: 'shipped' },
    observedAt: '2026-11-02T11:59:00Z', issuedAt: '2026-11-02T11:59:00Z', nonce,
    attester: { account, kind: 'SHIPPING' },
  }, signer as never)
}

function service(closeTime: string, opts: { registry?: AttesterRegistry; deny?: readonly string[]; template?: Template; snap?: LedgerSnapshot; store?: MemoryStateStore } = {}) {
  const source = new FixtureLedgerSource(opts.snap ?? snap(closeTime))
  const svc = new CosignerService({
    signer: localSigner(W.cosigner), source, templates: [opts.template ?? template], policies: [baseline, policy],
    attesters: opts.registry ?? shipped, attesterDeny: opts.deny, store: opts.store,
  })
  return { svc, source }
}

function verdict(t: Template, registry: AttesterRegistry = shipped): { a4: boolean; v18: boolean } {
  const a4 = validateTemplate(t, { authoring: true, registry: statementTypes, attesterRegistry: registry }).ok
  const v18 = validateTemplate(t, { registry: statementTypes, attesterRegistry: registry }).ok
  return { a4, v18 }
}

describe('validator and runtime parity', () => {
  function proof(attester: string, statementType: string, credentialType: string): Template {
    const t = structuredClone(template)
    t.deliveryProof = { attester, statementType, credentialType }
    t.attestationWindows = { ...t.attestationWindows, [statementType]: 'shipBy' }
    return t
  }

  const cases: Array<{ name: string; template: Template; record: EngagementRecord; accept: boolean }> = [
    { name: 'shipping / shipping.shipped/1', template, record: record(), accept: true },
    {
      name: 'unknown slot',
      template: proof('notaslot', 'shipping.shipped/1', 'ENG/ATTESTER/SHIPPING'),
      record: record({ attesters: { notaslot: { accounts: [carrier.address], types: ['shipping.shipped/1'] } } }),
      accept: false,
    },
    {
      name: 'slot is a role',
      template: proof('counterparty', 'shipping.shipped/1', 'ENG/ATTESTER/SHIPPING'),
      record: record({ attesters: { counterparty: { accounts: [carrier.address], types: ['shipping.shipped/1'] } } }),
      accept: false,
    },
    {
      name: 'statement type is not in the slot',
      template: proof('shipping', 'registry.transfer/1', 'ENG/ATTESTER/SHIPPING'),
      record: record({ attesters: { shipping: { accounts: [carrier.address], types: ['registry.transfer/1'] } } }),
      accept: false,
    },
    {
      name: 'credential type is not the slot credential',
      template: proof('shipping', 'shipping.shipped/1', 'ENG/ATTESTER/INSPECTION'),
      record: record(),
      accept: false,
    },
    {
      name: 'gate slot used as delivery proof',
      template: proof('classifier', 'merchant.category/1', 'ENG/ATTESTER/CLASSIFICATION'),
      record: record({ attesters: { classifier: { accounts: [carrier.address] } } }),
      accept: false,
    },
  ]

  it.each(cases)('$name: A4, V18 and register $accept', async ({ template: t, record: rec, accept }) => {
    const found = verdict(t)
    expect(found.a4).toBe(accept)
    expect(found.v18).toBe(accept)
    const { svc } = service(OPEN, { template: t })
    const pending = svc.register(rec, mandate())
    if (accept) await expect(pending).resolves.toMatchObject({ ok: true })
    else await expect(pending).rejects.toThrow(/INVALID_TERMS:/)
  })

  it('a delivery slot with mayBeParty is rejected by A4, V18 and register', async () => {
    const registry: AttesterRegistry = structuredClone(shipped)
    registry.slots.shipping = { ...registry.slots.shipping, mayBeParty: true }
    expect(verdict(template, registry)).toEqual({ a4: false, v18: false })
    const { svc } = service(OPEN, { registry })
    await expect(svc.register(record(), mandate())).rejects.toThrow(/INVALID_TERMS: deliveryProof\.attester:/)
  })

  it('a deprecated slot is rejected by A4, V18 and register', async () => {
    const registry: AttesterRegistry = structuredClone(shipped)
    registry.slots.shipping = { ...registry.slots.shipping, status: 'deprecated' }
    expect(verdict(template, registry)).toEqual({ a4: false, v18: false })
    const { svc } = service(OPEN, { registry })
    await expect(svc.register(record(), mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.shipping is not an active attester slot/)
  })
})

describe('mayBeParty', () => {
  function procurement() {
    return new CosignerService({
      signer: localSigner(W.cosigner),
      source: new FixtureLedgerSource(b1Ledger()),
      templates: [templates.procurement],
      policies: [policies.baseline, policies.procurement],
      attesters: shipped,
    })
  }

  it('registers procurement when the approver is the owner and deleteTo', async () => {
    const rec = b1Engagement({
      deleteTo: W.treasury.address,
      attesters: {
        approver: { accounts: [W.treasury.address] },
        vendor: { accounts: [W.vendorA.address, W.vendorB.address] },
      },
    })
    const svc = procurement()
    await expect(svc.register(rec, b1Mandate())).resolves.toMatchObject({ ok: true })
    await svc.ingest('eng_b1_fixture', b1Approval('sha256:intent', W.treasury))
  })

  it('refuses the agent, the cosigner, and the fee account as approver, and the agent as vendor', async () => {
    const svc = procurement()
    const vendor = { accounts: [W.vendorA.address, W.vendorB.address] }
    const agent = b1Engagement({ attesters: { approver: { accounts: [W.agent.address] }, vendor } })
    await expect(svc.register(agent, b1Mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.approver account .* is a party/)
    const cosigner = b1Engagement({ attesters: { approver: { accounts: [W.cosigner.address] }, vendor } })
    await expect(svc.register(cosigner, b1Mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.approver account .* is a party/)
    const asVendor = b1Engagement({ attesters: { approver: { accounts: [W.controller.address] }, vendor: { accounts: [W.agent.address] } } })
    await expect(svc.register(asVendor, b1Mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.vendor account .* is a party/)
    const fee = b1Engagement({
      fee: { bps: 50, to: W.service.address },
      attesters: { approver: { accounts: [W.service.address] }, vendor },
    })
    await expect(svc.register(fee, b1Mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.approver account .* is a party, the fee account, or deleteTo/)
  })

  it('lets the owner post approval.payment/1 and refuses the agent set as approver', () => {
    const vendor = { accounts: [W.vendorA.address, W.vendorB.address] }
    const owner = b1Engagement({
      deleteTo: W.treasury.address,
      attesters: { approver: { accounts: [W.treasury.address] }, vendor },
    })
    const agent = b1Engagement({ attesters: { approver: { accounts: [W.agent.address] }, vendor } })
    expect(attesterSlotAllowsParty(owner, templates.procurement, shipped, W.treasury.address, 'approval.payment/1')).toBe(true)
    expect(attesterSlotAllowsParty(agent, templates.procurement, shipped, W.agent.address, 'approval.payment/1')).toBe(false)
    expect(attesterSlotAllowsParty(agent, templates.procurement, shipped, W.cosigner.address, 'approval.payment/1')).toBe(false)
    const principal = record({ attesters: { approver: { accounts: [W.dana.address] } } })
    expect(attesterSlotAllowsParty(principal, template, shipped, W.dana.address, 'approval.payment/1')).toBe(true)
    const counterparty = record({ attesters: { approver: { accounts: [W.atlas.address] } } })
    expect(attesterSlotAllowsParty(counterparty, template, shipped, W.atlas.address, 'approval.payment/1')).toBe(false)
    const arbiter = record({ attesters: { approver: { accounts: [W.arbiter.address] } } })
    expect(attesterSlotAllowsParty(arbiter, template, shipped, W.arbiter.address, 'approval.payment/1')).toBe(false)
    const ownerStmt = verifyStatements([b1Approval('sha256:intent', W.treasury)], owner, b1Ledger(), undefined, undefined, shipped, templates.procurement)
    expect(ownerStmt.rejected.map((row) => row.code)).not.toContain('SELF_ATTESTED')
    const agentStmt = verifyStatements([b1Approval('sha256:intent', W.agent)], agent, b1Ledger(), undefined, undefined, shipped, templates.procurement)
    expect(agentStmt.rejected.map((row) => row.code)).toContain('SELF_ATTESTED')
  })
})

describe('a party named in a gate slot keeps its party statements', () => {
  it('accepts the principal\'s mandate and dispute type when the principal is also the approver', async () => {
    const rec = record({ attesters: { ...record().attesters, approver: { accounts: [W.dana.address] } } })
    const { svc } = service('2026-11-02T12:00:00Z')
    await expect(svc.register(rec, mandate())).resolves.toMatchObject({ ok: true })
    const result = verifyStatements([mandate()], rec, snap('2026-11-02T12:00:00Z'), undefined, undefined, shipped, template)
    expect(result.rejected).toEqual([])
    expect(result.verified.map((v) => v.statement.type)).toEqual(['party.mandate/1'])
    expect(checkAttesterStatement(rec, template, shipped, W.dana.address, 'party.dispute/1')).toEqual({ ok: true })
    // Still held to its slot for attester types: the principal cannot post the delivery proof or classify.
    expect(checkAttesterStatement(rec, template, shipped, W.dana.address, 'shipping.shipped/1')).toMatchObject({ ok: false, code: 'TYPE_NOT_ALLOWED' })
    expect(checkAttesterStatement(rec, template, shipped, W.dana.address, 'merchant.category/1')).toMatchObject({ ok: false, code: 'TYPE_NOT_ALLOWED' })
  })
})

describe('R1 register', () => {
  it('refuses a duplicate, a bad address, a party, the fee account and deleteTo', async () => {
    const { svc } = service(OPEN)
    const dup = record()
    dup.attesters = { shipping: { accounts: [carrier.address, carrier.address], types: ['shipping.shipped/1'] } }
    await expect(svc.register(dup, mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.shipping\.accounts lists/)

    const bad = record()
    bad.attesters = { shipping: { accounts: ['not-an-address'], types: ['shipping.shipped/1'] } }
    await expect(svc.register(bad, mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.shipping\.accounts/)

    const party = record()
    party.attesters = { shipping: { accounts: [W.atlas.address], types: ['shipping.shipped/1'] } }
    await expect(svc.register(party, mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.shipping account .* is a party/)

    const fee = record({ fee: { bps: 50, to: carrier.address } })
    await expect(svc.register(fee, mandate())).rejects.toThrow(/fee account, or deleteTo/)

    const sink = record({ deleteTo: carrier.address })
    await expect(svc.register(sink, mandate())).rejects.toThrow(/fee account, or deleteTo/)
  })

  it('refuses types wider than the slot, and an empty account list on a second slot', async () => {
    const { svc } = service(OPEN)
    const wide = record()
    wide.attesters = { shipping: { accounts: [carrier.address], types: ['shipping.shipped/1', 'party.invoice/1'] } }
    await expect(svc.register(wide, mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.shipping\.types is not a subset/)

    const empty = record()
    empty.attesters = {
      shipping: { accounts: [carrier.address], types: ['shipping.shipped/1'] },
      approver: { accounts: [] },
    }
    await expect(svc.register(empty, mandate())).rejects.toThrow(/INVALID_TERMS: record\.attesters\.approver\.accounts/)
  })

  it('requires an accepted unexpired credential when the slot says required', async () => {
    const inspector: AttesterSlot = {
      slot: 'inspector', class: 'gate', kind: 'INSPECTION', statementTypes: ['inspection.certificate/1'],
      credential: 'required', mayBeParty: false, status: 'active',
    }
    const registry: AttesterRegistry = { slots: { ...shipped.slots, inspector } }
    const rec = record({
      trust: { ...fixtureTrust([baseline, policy]), 'attester.accreditor': W.accreditor.address },
      attesters: {
        shipping: { accounts: [carrier.address], types: ['shipping.shipped/1'] },
        inspector: { accounts: [other.address], types: ['inspection.certificate/1'] },
      },
    })
    const missing = service(OPEN, { registry })
    await expect(missing.svc.register(rec, mandate())).rejects.toThrow(/NOT_ACCREDITED:/)

    const held = snap(OPEN, {
      credentials: [{ issuer: W.accreditor.address, subject: other.address, type: 'ENG/ATTESTER/INSPECTION', accepted: true, expiration: INSPECT_BY }],
    })
    const present = service(OPEN, { registry, snap: held })
    await expect(present.svc.register(rec, mandate())).resolves.toMatchObject({ ok: true })
  })
})

describe('R2 ingest', () => {
  it('uses the registry default when types is absent, and refuses the proof type from another slot', async () => {
    const open = record()
    delete open.attesters!.shipping.types
    const { svc } = service('2026-11-02T12:00:00Z')
    await svc.register(open, mandate())
    await svc.ingest(ENG, ship(carrier, 'r2-default'))
    await expect(svc.ingest(ENG, ship(carrier, 'r2-invoice', carrier.address, 'party.invoice/1'))).rejects.toThrow(/TYPE_NOT_ALLOWED/)

    const watcher: AttesterSlot = {
      slot: 'watcher', class: 'gate', kind: 'SHIPPING', statementTypes: ['shipping.shipped/1'],
      credential: 'expiry-if-present', mayBeParty: false, status: 'active',
    }
    const registry: AttesterRegistry = { slots: { ...shipped.slots, watcher } }
    const both = service('2026-11-02T12:00:00Z', { registry })
    const rec = record({
      engagementId: 'eng_attester_watcher',
      attesters: {
        shipping: { accounts: [carrier.address], types: ['shipping.shipped/1'] },
        watcher: { accounts: [other.address], types: ['shipping.shipped/1'] },
      },
    })
    await both.svc.register(rec, mandate('eng_attester_watcher'))
    const foreign = signStatement({
      v: 'eng.att/1', type: 'shipping.shipped/1', engagementId: 'eng_attester_watcher',
      subject: { item: 'sku-1' }, claim: { status: 'shipped' },
      observedAt: '2026-11-02T11:59:00Z', issuedAt: '2026-11-02T11:59:00Z', nonce: 'r2-watcher',
      attester: { account: other.address, kind: 'SHIPPING' },
    }, other)
    await expect(both.svc.ingest('eng_attester_watcher', foreign)).rejects.toThrow(/TYPE_NOT_ALLOWED/)
  })

  it('counts ALREADY_SHIPPED only for the delivery slot', async () => {
    const store = new MemoryStateStore()
    const first = service('2026-11-02T12:00:00Z', { store })
    await first.svc.register(record(), mandate())
    await first.svc.close()
    const decoy = ship(other, 'r2-decoy')
    await store.transaction((tx) => tx.putAttestation({
      engagementId: ENG, statement: decoy, receipt: { statement: decoy },
    }))
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    const reopened = await CosignerService.open({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline, policy],
      attesters: shipped, store,
    })
    await reopened.ingest(ENG, ship(carrier, 'r2-real'))
    await expect(reopened.ingest(ENG, ship(carrier, 'r2-second'))).rejects.toThrow(/ALREADY_SHIPPED/)
    await reopened.close()
  })

  it('refuses a deny-listed attester as NOT_A_PARTY', async () => {
    const { svc } = service('2026-11-02T12:00:00Z', { deny: [carrier.address] })
    await svc.register(record(), mandate())
    await expect(svc.ingest(ENG, ship(carrier, 'r2-denied'))).rejects.toThrow(new RegExp(`NOT_A_PARTY: ${carrier.address}`))
  })
})

describe('R3 error codes', () => {
  it('uses INVALID_TERMS for an unknown slot and does not add UNKNOWN_ATTESTER_SLOT', async () => {
    const t = structuredClone(template)
    t.deliveryProof = { ...t.deliveryProof!, attester: 'notaslot' }
    const { svc } = service(OPEN, { template: t })
    const rec = record({ attesters: { notaslot: { accounts: [carrier.address], types: ['shipping.shipped/1'] } } })
    await expect(svc.register(rec, mandate())).rejects.toThrow(/^INVALID_TERMS:/)
    await expect(svc.register(rec, mandate())).rejects.toThrow(/^(?!.*UNKNOWN_ATTESTER_SLOT)/)
  })
})

describe('R4 decide', () => {
  it('rejects the same missing-types statement ingest rejects, and accepts the registry default', async () => {
    const open = record()
    delete open.attesters!.shipping.types
    const { svc } = service('2026-11-02T12:00:00Z')
    await svc.register(open, mandate())
    const invoice = ship(carrier, 'r4-invoice', carrier.address, 'party.invoice/1')
    const shippedStmt = ship(carrier, 'r4-shipped')
    await expect(svc.ingest(ENG, invoice)).rejects.toThrow(/TYPE_NOT_ALLOWED/)
    await svc.ingest(ENG, shippedStmt)
    const tx = closeBatch([{ to: W.dana.address, value: '0', partial: true }], { account: eng.address, memos: [memo('eng/basis', 'default.refund')] })
    const refused = await svc.decide({ engagementId: ENG, stage: 'default.refund', tx, statements: [invoice] })
    expect(refused.statementsRejected.map((row) => row.code)).toContain('TYPE_NOT_ALLOWED')
    const allowed = await svc.decide({ engagementId: ENG, stage: 'default.refund', tx, statements: [shippedStmt] })
    expect(allowed.statementsRejected.map((row) => row.code)).not.toContain('TYPE_NOT_ALLOWED')
  })
})

describe('R5 arbiter check 5', () => {
  it('accepts the delivery slot RegularKey and refuses a deny-listed proof', async () => {
    const ledger = snap('2026-11-02T12:00:00Z', {
      accounts: { [carrier.address]: { exists: true, masterDisabled: false, regularKey: clerk.address } },
    })
    const { svc, source } = service('2026-11-02T12:00:00Z', { snap: ledger })
    await svc.register(record(), mandate())
    await svc.ingest(ENG, ship(clerk, 'r5-clerk', carrier.address))
    source.snap = snap('2026-11-11T00:00:01Z', {
      accounts: { [carrier.address]: { exists: true, masterDisabled: false, regularKey: clerk.address } },
    })
    const proposed = await svc.proposeTimeout(ENG, 'default.release')
    expect(proposed.decision).toBe('SIGN')
    const accepted = await svc.verifyTimeout(ENG, {
      outcome: 'default.release', tx: proposed.proposal!.txJson, builtAtLedger: proposed.proposal!.builtAtLedger,
      statements: svc.statements(ENG), partyAccount: W.atlas.address,
    })
    expect(accepted).toEqual({ ok: true })

    const denied = verifyArbiterTimeout({
      outcome: 'default.release', record: svc.engagement(ENG)!, template, layers: [baseline, policy],
      ledger: source.snap, tx: proposed.proposal!.txJson, builtAtLedger: proposed.proposal!.builtAtLedger,
      statements: svc.statements(ENG), partyAccount: W.atlas.address,
      attesters: shipped, attesterDeny: [carrier.address],
    })
    expect(denied).toEqual({ ok: false, check: 5, reason: `NOT_A_PARTY: ${carrier.address}` })
  })
})

describe('R5 arbiter check 5 after the proof was receipted', () => {
  async function receipted(proofSigner = carrier) {
    const { svc, source } = service('2026-11-02T12:00:00Z', {
      snap: snap('2026-11-02T12:00:00Z', { accounts: { [carrier.address]: { exists: true, masterDisabled: false, regularKey: null } } }),
    })
    await svc.register(record(), mandate())
    await svc.ingest(ENG, ship(proofSigner, 'r5-after', carrier.address))
    return { svc, source }
  }

  it('still accepts a master-signed proof after the carrier disables its master key and sets a RegularKey', async () => {
    const { svc, source } = await receipted()
    source.snap = snap('2026-11-11T00:00:01Z', {
      accounts: { [carrier.address]: { exists: true, masterDisabled: true, regularKey: clerk.address } },
    })
    const proposed = await svc.proposeTimeout(ENG, 'default.release')
    expect(proposed.decision).toBe('SIGN')
    await expect(svc.verifyTimeout(ENG, {
      outcome: 'default.release', tx: proposed.proposal!.txJson, builtAtLedger: proposed.proposal!.builtAtLedger,
      statements: svc.statements(ENG), partyAccount: W.atlas.address,
    })).resolves.toEqual({ ok: true })
  })

  it('applies the deny list forward-only: a proof receipted before the listing still counts', async () => {
    const { svc, source } = await receipted()
    source.snap = snap('2026-11-11T00:00:01Z', { accounts: { [carrier.address]: { exists: true, masterDisabled: false, regularKey: null } } })
    const proposed = await svc.proposeTimeout(ENG, 'default.release')
    const [proof] = svc.statements(ENG).filter((s) => s.type === 'shipping.shipped/1')
    const input = {
      outcome: 'default.release' as const, record: svc.engagement(ENG)!, template, layers: [baseline, policy],
      ledger: source.snap, tx: proposed.proposal!.txJson, builtAtLedger: proposed.proposal!.builtAtLedger,
      statements: svc.statements(ENG), partyAccount: W.atlas.address, attesters: shipped, attesterDeny: [carrier.address],
    }
    const anchor = { receivedAt: '2026-11-02T12:00:00Z', attesterIsParty: false, signerPublicKey: proof.proof!.publicKey, type: proof.type }
    expect(verifyArbiterTimeout({ ...input, receipted: new Map([[proof.id, anchor]]) })).toEqual({ ok: true })
    expect(verifyArbiterTimeout(input)).toEqual({ ok: false, check: 5, reason: `NOT_A_PARTY: ${carrier.address}` })
  })
})

describe('R6 pins', () => {
  it('records the registry hashes and does not quarantine when a slot is later deprecated', async () => {
    const store = new MemoryStateStore()
    const { svc } = service('2026-11-02T12:00:00Z', { store })
    await svc.register(record(), mandate())
    const saved = (await store.loadAll()).engagements[0]
    expect(saved.pins.attesterHashes?.shipping).toBe(documentHash(shipped.slots.shipping))
    await svc.close()

    const deprecated: AttesterRegistry = structuredClone(shipped)
    deprecated.slots.shipping = { ...deprecated.slots.shipping, status: 'deprecated' }
    expect(documentHash(deprecated.slots.shipping)).not.toBe(saved.pins.attesterHashes?.shipping)
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    const reopened = await CosignerService.open({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline, policy],
      attesters: deprecated, store,
    })
    await reopened.ingest(ENG, ship(carrier, 'r6-still'))
    const again = record({ engagementId: 'eng_attester_new' })
    await expect(reopened.register(again, mandate('eng_attester_new'))).rejects.toThrow(/not an active attester slot/)
    await reopened.close()
  })
})

describe('attester registry drift', () => {
  const shippingFile = {
    slot: 'shipping', class: 'delivery', kind: 'SHIPPING', statementTypes: ['shipping.shipped/1'],
    credential: 'expiry-if-present', mayBeParty: false, status: 'active',
  }
  const vendorFile = {
    slot: 'vendor', class: 'gate', statementTypes: ['party.invoice/1'],
    credential: 'none', mayBeParty: true, status: 'active',
  }

  function put(dir: string, name: string, body: unknown): void {
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify(body)}\n`)
  }

  function load(dir: string): AttesterRegistry {
    return loadAttesterRegistry(dir, { statementTypes, selfAttest })
  }

  function warnings(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
    return spy.mock.calls.flatMap((call) => {
      const text = String(call[0])
      if (!text.includes('attester_registry_drift')) return []
      return [JSON.parse(text) as Record<string, unknown>]
    })
  }

  async function registered(dir: string): Promise<{ store: MemoryStateStore; hash: string }> {
    const registry = load(dir)
    const store = new MemoryStateStore()
    const { svc } = service('2026-11-02T12:00:00Z', { registry, store })
    await svc.register(record(), mandate())
    await svc.close()
    return { store, hash: documentHash(registry.slots.shipping) }
  }

  function reopen(store: MemoryStateStore, registry: AttesterRegistry) {
    const source = new FixtureLedgerSource(snap('2026-11-02T12:00:00Z'))
    return CosignerService.open({
      signer: localSigner(W.cosigner), source, templates: [template], policies: [baseline, policy],
      attesters: registry, store,
    })
  }

  it('warns with the old and new hash when a slot file changes, and the statement is still receipted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attester-drift-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      put(dir, 'shipping.json', shippingFile)
      put(dir, 'vendor.json', vendorFile)
      const { store, hash } = await registered(dir)
      put(dir, 'shipping.json', { ...shippingFile, status: 'deprecated' })
      const next = load(dir)
      const current = documentHash(next.slots.shipping)
      expect(current).not.toBe(hash)
      const reopened = await reopen(store, next)
      expect(warnings(warn)).toEqual([{
        level: 'warn', msg: 'attester_registry_drift', engagementId: ENG, slot: 'shipping', pinned: hash, current,
      }])
      await expect(reopened.register(record(), mandate())).resolves.toMatchObject({ ok: true })
      const proof = ship(carrier, 'drift-edited')
      await expect(reopened.ingest(ENG, proof)).resolves.toMatchObject({
        statement: expect.objectContaining({ type: 'cosigner.receipt/1' }),
      })
      await reopened.ingest(ENG, proof)
      expect(warnings(warn)).toHaveLength(1)
      expect(reopened.statements(ENG)).toHaveLength(1)
      await reopened.close()
    } finally {
      warn.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('warns missing when a slot file is deleted, and the deal still restores', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attester-drift-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      put(dir, 'shipping.json', shippingFile)
      put(dir, 'vendor.json', vendorFile)
      const { store, hash } = await registered(dir)
      fs.unlinkSync(path.join(dir, 'shipping.json'))
      const next = load(dir)
      expect(next.slots.shipping).toBeUndefined()
      const reopened = await reopen(store, next)
      expect(warnings(warn)).toEqual([{
        level: 'warn', msg: 'attester_registry_drift', engagementId: ENG, slot: 'shipping', pinned: hash, current: 'missing',
      }])
      expect(reopened.engagement(ENG)?.engagementId).toBe(ENG)
      await expect(reopened.ingest(ENG, ship(carrier, 'drift-missing'))).resolves.toMatchObject({
        statement: expect.objectContaining({ type: 'cosigner.receipt/1' }),
      })
      await reopened.close()
    } finally {
      warn.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('logs nothing on restore for a closed deal whose slot changed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attester-drift-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      put(dir, 'shipping.json', shippingFile)
      put(dir, 'vendor.json', vendorFile)
      const store = new MemoryStateStore()
      const { svc } = service('2026-11-02T12:00:00Z', { registry: load(dir), store })
      await svc.register(record(), mandate())
      await svc.markClosed(ENG)
      await svc.close()
      put(dir, 'shipping.json', { ...shippingFile, status: 'deprecated' })
      const reopened = await reopen(store, load(dir))
      expect(warnings(warn)).toEqual([])
      expect(reopened.engagement(ENG)?.engagementId).toBe(ENG)
      await reopened.close()
    } finally {
      warn.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('logs nothing when the pinned slot still matches, including a legacy deal with no attester hashes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attester-drift-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      put(dir, 'shipping.json', shippingFile)
      put(dir, 'vendor.json', vendorFile)
      const registry = load(dir)
      const store = new MemoryStateStore()
      const { svc } = service('2026-11-02T12:00:00Z', { registry, store })
      await svc.register(record(), mandate())
      expect(warnings(warn)).toEqual([])
      await svc.close()

      const same = await reopen(store, load(dir))
      expect(warnings(warn)).toEqual([])
      const proof = ship(carrier, 'drift-same')
      await expect(same.ingest(ENG, proof)).resolves.toMatchObject({
        statement: expect.objectContaining({ type: 'cosigner.receipt/1' }),
      })
      await same.ingest(ENG, proof)
      expect(warnings(warn)).toEqual([])
      await same.close()

      const legacyStore = new MemoryStateStore()
      const legacySvc = service('2026-11-02T12:00:00Z', { registry: load(dir), store: legacyStore }).svc
      await legacySvc.register(record(), mandate())
      await legacySvc.close()
      const saved = (await legacyStore.loadAll()).engagements[0]
      delete saved.pins.attesterHashes
      await legacyStore.transaction((tx) => tx.putEngagement(saved))
      const legacy = await reopen(legacyStore, load(dir))
      expect(warnings(warn)).toEqual([])
      await expect(legacy.ingest(ENG, ship(carrier, 'drift-legacy'))).resolves.toMatchObject({
        statement: expect.objectContaining({ type: 'cosigner.receipt/1' }),
      })
      await legacy.close()
    } finally {
      warn.mockRestore()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('R7 policy contract', () => {
  it('the policy att.list slot for each delivery proof type is the template slot', () => {
    const files = [
      ['templates/marketplace-escrow@1.json', 'policies/marketplace-escrow@1.1.0.json'],
      ['templates/job-escrow@1.json', 'policies/job-escrow@1.0.0.json'],
      ['templates/asset-transfer@1.json', 'policies/asset-transfer@1.0.0.json'],
      ['templates/shopping@1.json', 'policies/shopping@1.0.0.json'],
      ['templates/procurement@1.json', 'policies/procurement@1.4.0.json'],
      ['templates/hotel@1.json', 'policies/hotel@1.1.0.json'],
      ['templates/hotel@2.json', 'policies/hotel@2.0.0.json'],
    ] as const
    for (const [templateFile, policyFile] of files) {
      const t = readJson<Template>(templateFile)
      const text = fs.readFileSync(path.join(root, policyFile), 'utf8')
      const calls = [...text.matchAll(/att\.list\(\s*'([^']+)'\s*,\s*'([^']+)'\s*\)/g)]
      if (!t.deliveryProof) {
        expect(calls.some(([, type]) => type === t.deliveryProof?.statementType)).toBe(false)
        continue
      }
      const proofCalls = calls.filter(([, type]) => type === t.deliveryProof!.statementType)
      expect(proofCalls.length, templateFile).toBeGreaterThan(0)
      for (const [, , slot] of proofCalls) expect(slot, templateFile).toBe(t.deliveryProof.attester)
    }
  })
})
