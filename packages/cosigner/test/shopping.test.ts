// shopping@1 through the co-signer: a party cannot classify a shop, a named classifier can,
// and the owner's close is advisory. The spend rules themselves are the r2 vectors.
import { describe, expect, it } from 'vitest'
import { localSigner } from '@eng/core'
import { buildCloseBatch, memo } from '@eng/ledger'
import { CosignerService, FixtureLedgerSource } from '@eng/cosigner'
import { LEDGER_INDEX, NOW, RLUSD_HEX, W, policies, r2Engagement, r2Ledger, r2Mandate, r2Payment, statement, templates } from '../../policy/test/fixtures.ts'

const ENG = 'eng_r2_fixture'

function category(signer: typeof W.classifier, merchant: string, name: string) {
  return statement(signer, {
    kind: 'CLASSIFIER', type: 'merchant.category/1', engagementId: ENG,
    subject: { account: merchant }, claim: { category: name },
    observedAt: NOW, issuedAt: NOW,
  })
}

async function setup() {
  const svc = new CosignerService({
    signer: localSigner(W.cosigner), source: new FixtureLedgerSource(r2Ledger()),
    templates: [templates.shopping], policies: [policies.baseline, policies.shopping],
  })
  await svc.register(r2Engagement({ deleteTo: W.service.address }), r2Mandate())
  return svc
}

describe('shopping@1 co-signer', () => {
  it('refuses a category the agent signs and accepts the named classifier', async () => {
    const svc = await setup()
    const self = category(W.agent, W.vendorA.address, 'retail.grocery')
    await expect(svc.ingest(ENG, self)).rejects.toThrow(/SELF_ATTESTED/)
    await svc.ingest(ENG, category(W.classifier, W.vendorA.address, 'retail.grocery'))
    await svc.ingest(ENG, category(W.classifier, W.vendorB.address, 'gambling.casino'))

    const ok = await svc.decide({ engagementId: ENG, stage: 'spend', tx: r2Payment(W.vendorA.address, '800') })
    expect(ok.decision).toBe('SIGN')
    expect(ok.failing).toEqual([])
    expect(ok.signerBlob).toMatch(/^[0-9A-F]+$/)

    const refused = await svc.decide({ engagementId: ENG, stage: 'spend', tx: { ...r2Payment(W.vendorB.address, '800'), Sequence: 22 } })
    expect(refused.decision).toBe('REFUSE')
    expect(refused.failing).toEqual(['SH2'])
    expect(refused.signerBlob).toBeUndefined()
  })

  it('evaluates the owner close and does not sign it', async () => {
    const svc = await setup()
    const close = buildCloseBatch({
      eng: W.engR2.address, currency: RLUSD_HEX, issuer: W.issuer.address,
      payouts: [{ to: W.treasury.address, partial: true }], deleteTo: W.service.address,
      seq: 30, lastLedgerSequence: LEDGER_INDEX + 20, memos: [memo('eng/basis', 'owner.close')],
      fees: { base: 10, reserveBase: 1_000_000, inc: 200_000 }, signatures: 1,
    })
    const r = await svc.decide({ engagementId: ENG, stage: 'close.owner', tx: close })
    expect(r.failing).toEqual([])
    expect(r.decision).toBe('SIGN')
    expect(r.advisory).toBe(true)
    expect(r.signerBlob).toBeUndefined()
    expect(svc.inflightFor(ENG)).toHaveLength(0)
  })
})
