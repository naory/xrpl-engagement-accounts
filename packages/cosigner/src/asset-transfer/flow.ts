// AssetTransferFlow: one asset-transfer@1 deal on a live XRPL network.
// Nothing is pre-signed and the open Batch books no Tickets. A named registry posts
// registry.transfer/1. There is no holdback. Missed deadlines are signed live.
import xrpl from 'xrpl'
import { newNonce, parseAmount, signStatement, type AssetDef, type Statement, type StatementBody } from '@eng/core'
import type { EngagementRecord } from '@eng/policy'
import templateJson from '../../../../templates/asset-transfer@1.json' with { type: 'json' }
import type { CosignerService, Receipt } from '../service.ts'
import { marketplaceReleasePayouts } from '../marketplace-escrow/flow.ts'
import {
  ASF_DISABLE_MASTER, TF_SET_NO_RIPPLE,
  accountInfo, addBatchSigner, buildCloseBatch, buildOpenBatch, combine, currentLedger, innerResults, iou,
  lookupTx, memo, multisignBlob, sendSimple, submit, type Fees, type SubmitResult,
} from '../xrpl-io.ts'

type Json = Record<string, unknown>
type Client = InstanceType<typeof xrpl.Client>
type Wallet = InstanceType<typeof xrpl.Wallet>
type Payout = { to: string; value?: string; partial?: boolean }

const TEMPLATE = 'settlement-vault/asset-transfer@1'
const FEE_BPS = 50

export interface AssetCast {
  issuer: Wallet
  buyer: Wallet
  seller: Wallet
  arbiter: Wallet
  accreditor: Wallet
  registry: Wallet
  service: Wallet
  currency: string
}

export interface AssetStepResult {
  step: string
  stage?: string
  decision?: 'SIGN' | 'REFUSE'
  failing?: string[]
  tx?: string
  final?: string
  payouts?: Array<{ to: string; value: string }>
  receipt?: { statementId: string; statementType: string; receivedAt: string; ledgerIndex: number }
}

const locks = new Map<string, Promise<unknown>>()
function withLock<T>(account: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(account) ?? Promise.resolve()
  const run = prev.then(fn, fn)
  locks.set(account, run.catch(() => undefined))
  return run
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

export class AssetTransferFlow {
  private id = ''
  private eng = ''
  private record: EngagementRecord | null = null
  private mandate: Statement | null = null
  private readonly asset: AssetDef
  private readonly price: string

  constructor(private readonly o: {
    client: Client
    svc: CosignerService
    cast: AssetCast
    fees: Fees
    price?: string
    timers?: { shipBy: number; inspectBy: number }
    issuerAddress?: string
    log?: (line: string) => void
  }) {
    this.price = o.price ?? '2.00'
    this.asset = { code: 'RLUSD', kind: 'IOU', currency: o.cast.currency, issuer: o.issuerAddress ?? o.cast.issuer.address, decimals: 6 }
  }

  private get issuerAddress(): string { return this.o.issuerAddress ?? this.o.cast.issuer.address }

  get engagementId(): string { return this.id }
  get account(): string { return this.eng }

  static precreateDrops(fees: Fees): number {
    return fees.reserveBase + fees.inc * 2 + 1_000_000
  }

  async precreate(): Promise<Wallet> {
    const { client, fees, cast } = this.o
    const drops = AssetTransferFlow.precreateDrops(fees)
    const eng = xrpl.Wallet.generate()
    await withLock(cast.service.address, async () => this.must(await sendSimple(client, cast.service, {
      TransactionType: 'Payment', Account: cast.service.address, Destination: eng.address, Amount: String(drops),
    }), 'pre-create fund'))
    this.must(await sendSimple(client, eng, {
      TransactionType: 'TrustSet', Account: eng.address, LimitAmount: iou(cast.currency, this.issuerAddress, '1000000000'), Flags: TF_SET_NO_RIPPLE,
    }), 'pre-create trust line')
    this.must(await sendSimple(client, eng, { TransactionType: 'SetRegularKey', Account: eng.address, RegularKey: cast.service.address }), 'pre-create SetRegularKey')
    this.must(await sendSimple(client, eng, { TransactionType: 'AccountSet', Account: eng.address, SetFlag: ASF_DISABLE_MASTER }), 'pre-create disable master')
    return eng
  }

  async open(eng: Wallet, t0: number): Promise<AssetStepResult> {
    const { client, svc, cast, fees } = this.o
    this.eng = eng.address
    this.id = `eng_${eng.address.slice(1, 9)}`
    this.mandate = this.mandateFor()
    this.record = this.recordFor(t0)
    try {
      await svc.register(this.record, this.mandate)
    } catch (e) {
      return { step: 'register', final: (e as Error).message }
    }
    const opened = await withLock(eng.address, async () => {
      const seq = Number(((await accountInfo(client, eng.address))!.account_data as Json).Sequence)
      const funderSeq = Number(((await accountInfo(client, cast.buyer.address))!.account_data as Json).Sequence)
      const built = buildOpenBatch({
        eng: eng.address, funder: cast.buyer.address, currency: cast.currency, issuer: this.issuerAddress, amount: this.price,
        signerEntries: [[cast.buyer.address, 3], [cast.seller.address, 3], [cast.arbiter.address, 4], [svc.address, 2]],
        quorum: 7, seq, funderSeq, ticketCount: 0, memos: [memo('eng/open', `${this.id}|template=${TEMPLATE}`)], fees,
      })
      addBatchSigner(cast.buyer, built.tx)
      return { r: await submit(client, cast.service.sign(built.tx as never).tx_blob), tx: built.tx }
    })
    const final = await this.batchFinal(opened.r, opened.tx)
    if (final !== 'tesSUCCESS') return { step: 'open', tx: opened.r.hash, final }
    this.o.log?.(`${this.id}: opened ${eng.address}; nothing pre-signed`)
    return { step: 'open', tx: opened.r.hash, final }
  }

  /** Named registry posts registry.transfer/1. The seller cannot post this. */
  async transfer(observedAt?: string): Promise<AssetStepResult> {
    const at = observedAt ?? iso(Date.now())
    const s = this.stmt(this.o.cast.registry, 'REGISTRY', 'registry.transfer/1', { item: 'asset-1' }, { status: 'transferred' }, at)
    const receipt = await this.post(s)
    return { step: 'transfer', final: 'RECEIPTED', receipt }
  }

  /** Buyer confirms: seller gets the price less the fee, with nothing held back. */
  async releaseConfirm(): Promise<AssetStepResult> {
    const { cast } = this.o
    const payouts: Payout[] = [...marketplaceReleasePayouts(this.price, FEE_BPS, cast.seller.address, cast.service.address)]
    const held = parseAmount(await this.balance(), this.asset).minor
    const price = parseAmount(this.price, this.asset).minor
    if (held > price) payouts.push({ to: cast.buyer.address, partial: true })
    const tx = await this.liveClose(payouts, 'release.confirm', 3)
    return this.cosigned('release.confirm', tx, [cast.buyer, cast.seller])
  }

  private mandateFor(): Statement {
    const at = iso(Date.now())
    return this.stmt(this.o.cast.buyer, 'PRINCIPAL', 'party.mandate/1', { mandateId: `mnd_${this.id}` }, {
      maximum: this.price, payee: this.o.cast.seller.address, expires: at,
    }, at)
  }

  private recordFor(t0: number): EngagementRecord {
    const { cast, svc } = this.o
    const fileTimers = (templateJson as { timers: Record<string, { durationSecs: number }> }).timers
    const shipBy = this.o.timers?.shipBy ?? fileTimers.shipBy.durationSecs
    const inspectBy = this.o.timers?.inspectBy ?? fileTimers.inspectBy.durationSecs
    const at = (secs: number) => iso(t0 + secs * 1000)
    return {
      engagementId: this.id, template: TEMPLATE, account: this.eng, asset: 'RLUSD',
      parties: { principal: cast.buyer.address, counterparty: cast.seller.address, arbiter: cast.arbiter.address, cosigner: svc.address },
      fee: { bps: FEE_BPS, to: cast.service.address }, deleteTo: cast.service.address,
      amount: { asset: 'RLUSD', value: this.price },
      timers: { open: iso(t0), shipBy: at(shipBy), inspectBy: at(inspectBy) },
      attesters: { registry: { accounts: [cast.registry.address], kind: 'REGISTRY', types: ['registry.transfer/1'] } },
      state: 'OPEN', consumed: [], mandateId: this.mandate!.id,
      trust: { 'arbiter.accreditor': cast.accreditor.address, 'rlusd.issuer': this.issuerAddress },
    }
  }

  private async liveClose(payouts: Payout[], basis: string, signatures: number): Promise<Json> {
    const { client, cast, fees } = this.o
    const seq = Number(((await accountInfo(client, this.eng))!.account_data as Json).Sequence)
    return buildCloseBatch({
      eng: this.eng, currency: cast.currency, issuer: this.issuerAddress, payouts, deleteTo: cast.service.address,
      seq, lastLedgerSequence: (await currentLedger(client)) + 20, memos: [memo('eng/basis', basis)], fees, signatures,
    })
  }

  private async cosigned(stage: string, tx: Json, signers: Wallet[]): Promise<AssetStepResult> {
    const { svc } = this.o
    const blobs = signers.map((w) => multisignBlob(w, tx))
    const d = await svc.decide({ engagementId: this.id, stage, txBlob: blobs[0] })
    if (d.decision !== 'SIGN' || !d.signerBlob) return { step: stage, stage, decision: d.decision, failing: d.failing }
    const r = await submit(this.o.client, combine([...blobs, d.signerBlob]))
    return { step: stage, stage, decision: d.decision, failing: d.failing, ...(await this.closeResult(r, tx)) }
  }

  private async balance(): Promise<string> {
    const r = await this.o.client.request({ command: 'account_lines', account: this.eng, peer: this.issuerAddress, ledger_index: 'validated' })
    return r.result.lines.find((l) => l.currency === this.o.cast.currency)?.balance ?? '0'
  }

  private stmt(signer: Wallet, kind: string, type: string, subject: Json, claim: Json, at: string): Statement {
    const body: StatementBody = {
      v: 'eng.att/1', type, engagementId: this.id, subject, claim, observedAt: at, issuedAt: at, nonce: newNonce(),
      attester: { account: signer.address, kind },
    }
    return signStatement(body, signer)
  }

  private async post(s: Statement): Promise<NonNullable<AssetStepResult['receipt']>> {
    const r: Receipt = await this.o.svc.ingest(this.id, s)
    const subject = r.statement.subject as { statementId: string; statementType: string }
    const claim = r.statement.claim as { receivedAt: string; ledgerIndex: number }
    return { statementId: subject.statementId, statementType: subject.statementType, receivedAt: claim.receivedAt, ledgerIndex: claim.ledgerIndex }
  }

  private must(r: SubmitResult, label: string): SubmitResult {
    if (r.final !== 'tesSUCCESS') throw new Error(`${label} failed: ${r.final} (${r.hash})`)
    return r
  }

  private async batchFinal(r: SubmitResult, tx: Json): Promise<string> {
    if (r.final !== 'tesSUCCESS') return r.final
    const inn = await innerResults(this.o.client, tx)
    return inn.every((i) => i.applied && i.result === 'tesSUCCESS') ? 'tesSUCCESS' : `${r.final} (inner ${inn.map((i) => i.result ?? 'not applied').join(',')})`
  }

  private async closeResult(r: SubmitResult, tx: Json): Promise<Pick<AssetStepResult, 'tx' | 'final' | 'payouts'>> {
    const final = await this.batchFinal(r, tx)
    const payouts: Array<{ to: string; value: string }> = []
    if (final === 'tesSUCCESS') {
      for (const i of await innerResults(this.o.client, tx)) {
        const t = await lookupTx(this.o.client, i.hash)
        const txj = (t?.tx_json ?? t) as Json | undefined
        if (txj?.TransactionType !== 'Payment') continue
        const d = ((t!.meta as Json).delivered_amount ?? txj.DeliverMax ?? txj.Amount) as { value?: string }
        payouts.push({ to: String(txj.Destination), value: String(d?.value) })
      }
    }
    return { tx: r.hash, final, payouts }
  }
}
