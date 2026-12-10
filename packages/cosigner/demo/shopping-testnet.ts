// shopping@1 on XRPL Testnet. The co-signer runs in this process.
// Wallets come from the Testnet faucet. Seeds are never printed or written.
//
//   npm run demo:shopping
//
// The shipped template and policy stay as they are. shopping@1 is an owner wallet:
// owner 2, agent 1, co-signer 1, quorum 2, zero Tickets. It is not the 3/3/4/2
// quorum 7 shape used by marketplace-escrow, job-escrow and asset-transfer.
// There is no timeout stage. The refund path is owner.close: the owner sweeps
// the unspent RLUSD back to themselves and deletes the account. The co-signer
// evaluates that close and does not sign it (enforcement advisory).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import xrpl from 'xrpl'
import { localSigner, newNonce, signStatement, type Statement, type Template } from '@eng/core'
import { layerHash, type EngagementRecord, type PolicyDoc } from '@eng/policy'
import { CosignerService, XrplLedgerSource, ledgerClock, resolveTestnetEndpoint, type DecideResponse } from '../src/index.ts'
import { assertDemoNetwork } from './network-guard.ts'
import {
  ASF_DEFAULT_RIPPLE, ASF_DISABLE_MASTER, LSF_DISABLE_MASTER, TF_SET_NO_RIPPLE,
  accountInfo, addBatchSigner, buildCloseBatch, buildOpenBatch, combine, currencyHex, currentLedger, iou, iouBalance,
  memo, multisigFee, multisignBlob, sendSimple, serverFees, sleep, submit,
  type Fees, type SubmitResult,
} from '../src/xrpl-io.ts'

type Wallet = InstanceType<typeof xrpl.Wallet>
type Client = InstanceType<typeof xrpl.Client>
type Json = Record<string, unknown>

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const RIPPLE_ISSUER = 'rQhWct2fv4Vc4KRjRgMrxa8xPN9Zx9iLKV'
const CUR = currencyHex('RLUSD')
const XRP_CAP = 50_000_000
const HAPPY_FUND = '4'
const SPEND = '2'
const REFUND_FUND = '2'
const WEEKLY = '100.00'
const BUDGET = '100.00'
let EXPLORER = 'https://testnet.xrpl.org/transactions/'

const results: Json & { tests: Json[]; accounts: Record<string, string>; faucet: Record<string, string>; txs: Json[] } = {
  demo: 'shopping@1',
  startedAt: new Date().toISOString(), accounts: {}, faucet: {}, txs: [], tests: [],
  weights: 'owner 2, agent 1, co-signer 1', quorum: 2, tickets: 0, issuerFallback: false,
}
const log = (...a: unknown[]) => console.log('   ·', ...a)
function record(id: string, name: string, expected: string, actual: string, pass: boolean, extra: Json = {}) {
  results.tests.push({ id, name, expected, actual, pass, ...extra })
  const link = extra.tx ? `\n     tx: ${EXPLORER}${extra.tx}` : ''
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}\n     expected: ${expected}\n     actual:   ${actual}${link}`)
}
function save(): void {
  const dir = path.join(here, 'results')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `shopping-${String(results.startedAt).replace(/[:.]/g, '-')}.json`), JSON.stringify(results, null, 2))
}
function noted(label: string, r: SubmitResult): SubmitResult {
  results.txs.push({ label, hash: r.hash, final: r.final, explorer: `${EXPLORER}${r.hash}` })
  if (r.final !== 'tesSUCCESS') throw new Error(`${label} failed: ${r.final} (${r.hash})`)
  return r
}
function isSocket(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e)
  return /WebSocket|not open|disconnected|Disconnected|readyState|ECONN|ETIMEDOUT|socket hang up|timeout/i.test(m)
}
async function ensure(client: Client, force = false): Promise<void> {
  if (!force && client.isConnected()) return
  log('websocket down; reconnecting')
  try { await client.disconnect() } catch { /* already closing */ }
  await sleep(1000)
  await client.connect()
  log('reconnected')
}
async function retryCall<T>(client: Client, label: string, fn: () => Promise<T>): Promise<T> {
  let last: unknown
  for (let i = 0; i < 5; i++) {
    try {
      await ensure(client)
      return await fn()
    } catch (e) {
      last = e
      if (!isSocket(e) || i === 4) throw e
      log(`${label}: ${String((e as Error).message).split('\n')[0]}; retry ${i + 1}`)
      await ensure(client, true)
      await sleep(1000 * (i + 1))
    }
  }
  throw last
}

async function fund(client: Client, label: string): Promise<Wallet> {
  for (let i = 0; i < 6; i++) {
    try {
      const funded = await client.fundWallet()
      results.accounts[label] = funded.wallet.address
      results.faucet[label] = String(funded.balance)
      log(`faucet ${label}: ${funded.wallet.address} payout ${funded.balance} XRP`)
      return funded.wallet
    } catch (e) {
      log(`faucet retry ${label}: ${(e as Error).message}`)
      await sleep(4000)
    }
  }
  throw new Error(`faucet failed for ${label}`)
}

async function topUp(client: Client, w: Wallet, label: string, minDrops: number): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const have = Number(((await accountInfo(client, w.address))!.account_data as Json).Balance)
    if (have >= minDrops) return
    try {
      const funded = await client.fundWallet(w)
      results.faucet[`${label} top-up ${i + 1}`] = String(funded.balance)
      log(`faucet ${label} top-up ${i + 1}: ${funded.balance} XRP`)
    } catch (e) { log(`top-up retry: ${(e as Error).message}`) }
    await sleep(2000)
  }
  throw new Error(`could not fund ${label}`)
}

async function buyRlusd(client: Client, buyer: Wallet, issuer: string, value: string): Promise<{ ok: true; hash: string } | { ok: false; reason: string }> {
  const found = await client.request({
    command: 'ripple_path_find', source_account: buyer.address, destination_account: buyer.address,
    destination_amount: { currency: CUR, issuer, value }, source_currencies: [{ currency: 'XRP' }],
  })
  const alt = found.result.alternatives?.[0]
  const drops = typeof alt?.source_amount === 'string' ? Number(alt.source_amount) : NaN
  if (!alt || !Number.isFinite(drops)) return { ok: false, reason: `no path for ${value} RLUSD` }
  if (drops > XRP_CAP) return { ok: false, reason: `${value} RLUSD costs ${drops} drops, over the 50 XRP cap` }
  const prepared = await client.autofill({
    TransactionType: 'Payment', Account: buyer.address, Destination: buyer.address,
    Amount: { currency: CUR, issuer, value }, SendMax: alt.source_amount, Paths: alt.paths_computed,
  })
  const signed = buyer.sign(prepared)
  const submitted = await retryCall(client, 'buy', () => client.submitAndWait(signed.tx_blob))
  const hash = submitted.result.hash
  const final = (submitted.result.meta as { TransactionResult?: string }).TransactionResult
  results.txs.push({ label: `buy ${value} RLUSD`, hash, final, explorer: `${EXPLORER}${hash}` })
  if (final !== 'tesSUCCESS') return { ok: false, reason: `buy ${value} ${final}` }
  log(`bought ${value} RLUSD`)
  return { ok: true, hash }
}

/** Ripple Testnet RLUSD has no usable path. Other failures must surface as themselves. */
function rlusdUnusable(e: unknown): boolean {
  const err = e as { message?: unknown; data?: { engine_result?: unknown; error?: unknown; error_message?: unknown } }
  const text = [err?.message, err?.data?.engine_result, err?.data?.error, err?.data?.error_message].map((v) => String(v ?? '')).join(' ').split('\n')[0]
  return /no path for |over the 50 XRP cap|\btecPATH_DRY\b|\btecPATH_PARTIAL\b|\bterNO_RIPPLE\b|\btecNO_PATH\b|\bnoPath\b|path not found/i.test(text)
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

function library(): { template: Template; policies: PolicyDoc[] } {
  const read = <T>(f: string) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')) as T
  return {
    template: read<Template>('templates/shopping@1.json'),
    policies: [read<PolicyDoc>('policies/baseline@1.1.0.json'), read<PolicyDoc>('policies/shopping@1.0.0.json')],
  }
}

async function waitAged(client: Client, accounts: string[]): Promise<void> {
  const headroom = 4 + 15
  for (;;) {
    const index = await retryCall(client, 'ledger', async () => (await ledgerClock(client)).index)
    let need = 0
    for (const a of accounts) {
      const info = await retryCall(client, 'account_info', () => accountInfo(client, a))
      need = Math.max(need, Number((info!.account_data as Json).Sequence) + headroom + 256)
    }
    if (index >= need) return
    log(`AccountDelete age: ledger ${index} / ${need}`)
    save()
    await sleep(20_000)
  }
}

const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
const near = (a: unknown, b: number) => Math.abs(Number(a) - Number(b)) < 1e-6

function category(signer: Wallet, engagementId: string, merchant: string, name: string): Statement {
  const at = isoNow()
  return signStatement({
    v: 'eng.att/1', type: 'merchant.category/1', engagementId,
    subject: { account: merchant }, claim: { category: name },
    observedAt: at, issuedAt: at, nonce: newNonce(),
    attester: { account: signer.address, kind: 'CLASSIFIER' },
  }, signer)
}

function mandateFor(owner: Wallet, engagementId: string, vendors: string[]): Statement {
  const expires = new Date(Date.now() + 7 * 86400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const at = isoNow()
  return signStatement({
    v: 'eng.att/1', type: 'party.mandate/1', engagementId,
    subject: { mandateId: `mnd_${engagementId}` },
    claim: { purpose: 'weekly household shopping', weeklyCap: WEEKLY, budget: BUDGET, vendors, categories: ['retail.grocery'], expires },
    observedAt: at, issuedAt: at, nonce: newNonce(),
    attester: { account: owner.address, kind: 'PRINCIPAL' },
  }, owner)
}

async function balanceOf(client: Client, account: string, issuer: string): Promise<number> {
  const raw = await retryCall(client, 'balance', () => iouBalance(client, account, CUR, issuer))
  return raw == null ? 0 : Number(raw)
}

async function main(): Promise<void> {
  const url = await resolveTestnetEndpoint()
  const client = new xrpl.Client(url, { timeout: 60_000 })
  await client.connect()
  let networkId: 1 | 2
  try {
    networkId = await assertDemoNetwork(client)
    if (networkId !== 1) throw new Error(`shopping demo runs on XRPL Testnet only (network_id ${networkId})`)
  } catch (e) {
    await client.disconnect().catch(() => undefined)
    throw e
  }
  EXPLORER = 'https://testnet.xrpl.org/transactions/'
  log(`connected ${url} network_id=${networkId}`)
  const fees: Fees = await serverFees(client)
  const owner = await fund(client, 'owner')
  const merchant = await fund(client, 'merchant')
  const service = await fund(client, 'service')
  const agent = xrpl.Wallet.generate()
  const cosigner = xrpl.Wallet.generate()
  const classifier = xrpl.Wallet.generate()
  const other = xrpl.Wallet.generate()
  Object.assign(results.accounts, { agent: agent.address, cosigner: cosigner.address, classifier: classifier.address, other: other.address })
  results.faucet.agent = 'not funded (signs only)'
  results.faucet.cosigner = 'not funded (signs only)'
  results.faucet.classifier = 'not funded (signs only)'
  results.faucet.other = 'not funded (address only)'

  let issuer = RIPPLE_ISSUER
  try {
    for (const w of [owner, merchant]) noted(`${w.address} trust`, await sendSimple(client, w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: iou(CUR, issuer, '1000000') }))
    const first = await buyRlusd(client, owner, issuer, '8.00')
    if (!first.ok) throw new Error(first.reason)
  } catch (e) {
    if (!rlusdUnusable(e)) throw e
    const why = (e as Error).message.split('\n')[0]
    log(`Ripple Testnet RLUSD was not usable (${why}). Fell back to a run-created issuer.`)
    results.issuerFallback = true
    const created = await fund(client, 'run-created issuer')
    issuer = created.address
    noted('DefaultRipple', await sendSimple(client, created, { TransactionType: 'AccountSet', Account: created.address, SetFlag: ASF_DEFAULT_RIPPLE }))
    for (const w of [owner, merchant]) noted('fallback trust', await sendSimple(client, w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: iou(CUR, issuer, '1000000') }))
    noted('issue RLUSD', await sendSimple(client, created, { TransactionType: 'Payment', Account: created.address, Destination: owner.address, Amount: iou(CUR, issuer, '8') }))
  }
  results.issuer = issuer
  log(results.issuerFallback ? `issuer fallback: run-created ${issuer}` : `issuer: Ripple Testnet RLUSD ${issuer}`)

  await topUp(client, service, 'service', 12_000_000)
  const happy = xrpl.Wallet.generate()
  const refund = xrpl.Wallet.generate()
  results.accounts.happy = happy.address
  results.accounts.refund = refund.address
  for (const eng of [happy, refund]) {
    noted(`create ${eng.address}`, await sendSimple(client, service, { TransactionType: 'Payment', Account: service.address, Destination: eng.address, Amount: xrpl.xrpToDrops(3) }))
    noted(`trust ${eng.address}`, await sendSimple(client, eng, { TransactionType: 'TrustSet', Account: eng.address, LimitAmount: iou(CUR, issuer, '1000000000'), Flags: TF_SET_NO_RIPPLE }))
    noted(`regular key ${eng.address}`, await sendSimple(client, eng, { TransactionType: 'SetRegularKey', Account: eng.address, RegularKey: service.address }))
    noted(`disable master ${eng.address}`, await sendSimple(client, eng, { TransactionType: 'AccountSet', Account: eng.address, SetFlag: ASF_DISABLE_MASTER }))
  }

  const stamp = Date.now().toString(36)
  const happyId = `eng_shop_${stamp}_a`
  const refundId = `eng_shop_${stamp}_b`
  const opened = async (id: string, eng: Wallet, amount: string) => {
    const seq = Number(((await retryCall(client, 'account_info', () => accountInfo(client, eng.address)))!.account_data as Json).Sequence)
    const funderSeq = Number(((await retryCall(client, 'account_info', () => accountInfo(client, owner.address)))!.account_data as Json).Sequence)
    const { tx } = buildOpenBatch({
      eng: eng.address, funder: owner.address, currency: CUR, issuer, amount,
      signerEntries: [[owner.address, 2], [agent.address, 1], [cosigner.address, 1]], quorum: 2,
      seq, funderSeq, ticketCount: 0,
      memos: [memo('eng/open', `${id}|template=owner-wallet/shopping@1`)], fees,
    })
    addBatchSigner(owner, tx)
    const r = await retryCall(client, 'open', () => submit(client, service.sign(tx as never).tx_blob))
    results.txs.push({ label: `open ${id}`, hash: r.hash, final: r.final, explorer: `${EXPLORER}${r.hash}` })
    const info = (await retryCall(client, 'account_info', () => accountInfo(client, eng.address)))!
    const d = info.account_data as Json
    const sl = ((info.signer_lists ?? d.signer_lists) as Json[] | undefined)?.[0] as Json | undefined
    const objects = await retryCall(client, 'account_objects', () => client.request({ command: 'account_objects', account: eng.address, ledger_index: 'validated', type: 'ticket' }))
    const tickets = objects.result.account_objects?.length ?? 0
    const bal = await balanceOf(client, eng.address, issuer)
    const weights = ((sl?.SignerEntries as Array<{ SignerEntry: { Account: string; SignerWeight: number } }> | undefined) ?? [])
      .map((e) => e.SignerEntry.SignerWeight).sort((a, b) => a - b).join('/')
    return { r, bal, tickets, weights, quorum: sl?.SignerQuorum, regularKey: d.RegularKey ?? null, masterDisabled: (Number(d.Flags) & LSF_DISABLE_MASTER) !== 0, ownerCount: Number(d.OwnerCount) }
  }

  const hOpen = await opened(happyId, happy, HAPPY_FUND)
  record('S1', 'open the shopping account', 'tesSUCCESS, quorum 2, weights 1/1/2, zero Tickets, balance 4', `${hOpen.r.final}; quorum=${hOpen.quorum}; weights=${hOpen.weights}; tickets=${hOpen.tickets}; ownerCount=${hOpen.ownerCount}; balance=${hOpen.bal}; masterDisabled=${hOpen.masterDisabled}; regularKey=${hOpen.regularKey ?? 'none'}`, hOpen.r.final === 'tesSUCCESS' && hOpen.quorum === 2 && hOpen.weights === '1/1/2' && hOpen.tickets === 0 && hOpen.ownerCount === 2 && near(hOpen.bal, 4) && hOpen.masterDisabled && hOpen.regularKey == null, { tx: hOpen.r.hash })
  if (hOpen.r.final !== 'tesSUCCESS') throw new Error('happy open failed; stopping')

  const rOpen = await opened(refundId, refund, REFUND_FUND)
  record('S2', 'open the unspent account', 'tesSUCCESS, quorum 2, weights 1/1/2, zero Tickets, balance 2', `${rOpen.r.final}; quorum=${rOpen.quorum}; weights=${rOpen.weights}; tickets=${rOpen.tickets}; balance=${rOpen.bal}`, rOpen.r.final === 'tesSUCCESS' && rOpen.quorum === 2 && rOpen.weights === '1/1/2' && rOpen.tickets === 0 && near(rOpen.bal, 2), { tx: rOpen.r.hash })
  if (rOpen.r.final !== 'tesSUCCESS') throw new Error('refund open failed; stopping')

  const { template, policies } = library()
  const trust = { 'rlusd.issuer': issuer }
  const svc = new CosignerService({ signer: localSigner(cosigner), source: new XrplLedgerSource(client), templates: [template], policies, trust })
  const register = async (id: string, eng: Wallet, mandate: Statement) => {
    const recordEng: EngagementRecord = {
      engagementId: id, template: 'owner-wallet/shopping@1', account: eng.address, asset: 'RLUSD',
      parties: { owner: owner.address, agent: agent.address, cosigner: cosigner.address },
      attesters: { classifier: { accounts: [classifier.address] } },
      deleteTo: service.address, state: 'OPEN', consumed: [], mandateId: mandate.id, trust,
    }
    const reg = await svc.register(recordEng, mandate)
    log(`registered ${id} layers ${reg.layers.map((h) => h.slice(0, 18)).join(', ')} policy ${layerHash(policies[1]).slice(0, 18)}`)
  }
  const happyMandate = mandateFor(owner, happyId, [merchant.address, other.address])
  const refundMandate = mandateFor(owner, refundId, [merchant.address, other.address])
  await register(happyId, happy, happyMandate)
  await register(refundId, refund, refundMandate)

  const self = await svc.ingest(happyId, category(agent, happyId, merchant.address, 'retail.grocery')).then(() => 'receipted', (e) => (e as Error).message)
  record('S3', 'the agent cannot classify a shop', 'SELF_ATTESTED', self, /SELF_ATTESTED/.test(self))

  const posted = await svc.ingest(happyId, category(classifier, happyId, merchant.address, 'retail.grocery')).then(() => 'receipted', (e) => (e as Error).message)
  record('S4', 'the named classifier posts groceries', 'receipted', posted, posted === 'receipted')
  const forbidden = await svc.ingest(happyId, category(classifier, happyId, other.address, 'gambling.casino')).then(() => 'receipted', (e) => (e as Error).message)
  record('S4b', 'the named classifier posts gambling.casino', 'receipted', forbidden, forbidden === 'receipted')

  let seq = Number(((await retryCall(client, 'account_info', () => accountInfo(client, happy.address)))!.account_data as Json).Sequence)
  const payment = async (account: string, to: string, value: string, sequence: number): Promise<Json> => ({
    TransactionType: 'Payment', Account: account, Destination: to, Amount: iou(CUR, issuer, value),
    Fee: multisigFee(fees.base, 2), Sequence: sequence, LastLedgerSequence: (await currentLedger(client)) + 20, SigningPubKey: '', Flags: 0,
    Memos: [memo('eng/basis', 'spend')],
  })
  const ask = async (id: string, tx: Json) => {
    const agentBlob = multisignBlob(agent, tx)
    const r = await retryCall(client, 'decide', () => svc.decide({ engagementId: id, stage: 'spend', txBlob: agentBlob, statements: [] }))
    log(`co-signer: ${r.decision}${r.failing.length ? ' ' + r.failing.join(',') : ''}`)
    return { r, agentBlob }
  }

  const preMerchant = await balanceOf(client, merchant.address, issuer)
  const happyTx = await payment(happy.address, merchant.address, SPEND, seq)
  const spent = await ask(happyId, happyTx)
  const settled = spent.r.decision === 'SIGN' ? await retryCall(client, 'spend', () => submit(client, combine([spent.agentBlob, spent.r.signerBlob!]))) : null
  if (settled) results.txs.push({ label: 'spend groceries', hash: settled.hash, final: settled.final, explorer: `${EXPLORER}${settled.hash}` })
  const merchantDelta = (await balanceOf(client, merchant.address, issuer)) - preMerchant
  record('S5', 'agent and co-signer pay the grocery merchant', 'SIGN, tesSUCCESS, merchant +2', `${spent.r.decision} ${spent.r.failing.join(',')}; ${settled?.final ?? 'not submitted'}; merchant +${merchantDelta}`, spent.r.decision === 'SIGN' && settled?.final === 'tesSUCCESS' && near(merchantDelta, 2), { tx: settled?.hash })

  const refused = await ask(happyId, await payment(happy.address, other.address, '1', seq + (settled?.final === 'tesSUCCESS' ? 1 : 0)))
  record('S6', 'a payment to a shop outside the mandate categories', 'REFUSE ["SH2"]', `${refused.r.decision} ${JSON.stringify(refused.r.failing)}`, refused.r.decision === 'REFUSE' && sameList(refused.r.failing, ['SH2']) && forbidden === 'receipted')

  log('waiting until both accounts can be deleted')
  await waitAged(client, [happy.address, refund.address])

  const closeOf = async (id: string, eng: Wallet): Promise<{ adv: DecideResponse; sent: SubmitResult | null; gone: boolean; delta: number }> => {
    const next = Number(((await retryCall(client, 'account_info', () => accountInfo(client, eng.address)))!.account_data as Json).Sequence)
    const pre = await balanceOf(client, owner.address, issuer)
    const close = buildCloseBatch({
      eng: eng.address, currency: CUR, issuer, payouts: [{ to: owner.address, partial: true }], deleteTo: service.address,
      seq: next, lastLedgerSequence: (await currentLedger(client)) + 20, memos: [memo('eng/basis', 'owner.close')], fees, signatures: 1,
    })
    const adv = await retryCall(client, 'close.owner', () => svc.decide({ engagementId: id, stage: 'close.owner', tx: close, statements: [] }))
    log(`co-signer (advisory) on ${id}: ${adv.decision}${adv.failing.length ? ' ' + adv.failing.join(',') : ''} advisory=${adv.advisory === true}`)
    const sent = adv.decision === 'SIGN' ? await retryCall(client, 'close', () => submit(client, combine([multisignBlob(owner, close)]))) : null
    if (sent) results.txs.push({ label: `close ${id}`, hash: sent.hash, final: sent.final, explorer: `${EXPLORER}${sent.hash}` })
    const gone = (await retryCall(client, 'account_info', () => accountInfo(client, eng.address))) === null
    const delta = (await balanceOf(client, owner.address, issuer)) - pre
    return { adv, sent, gone, delta }
  }

  const happyClose = await closeOf(happyId, happy)
  record('S7', 'owner sweeps the remainder and deletes the account', 'advisory SIGN, tesSUCCESS, owner +2, account deleted', `${happyClose.adv.decision} ${happyClose.adv.failing.join(',')}; advisory=${happyClose.adv.advisory === true}; ${happyClose.sent?.final ?? 'not submitted'}; owner +${happyClose.delta}; deleted=${happyClose.gone}`, happyClose.adv.decision === 'SIGN' && happyClose.adv.advisory === true && happyClose.sent?.final === 'tesSUCCESS' && near(happyClose.delta, 2) && happyClose.gone, { tx: happyClose.sent?.hash })

  const refundClose = await closeOf(refundId, refund)
  record('S8', 'owner refunds the unspent balance and deletes the account', 'advisory SIGN, tesSUCCESS, owner +2, account deleted', `${refundClose.adv.decision} ${refundClose.adv.failing.join(',')}; advisory=${refundClose.adv.advisory === true}; ${refundClose.sent?.final ?? 'not submitted'}; owner +${refundClose.delta}; deleted=${refundClose.gone}`, refundClose.adv.decision === 'SIGN' && refundClose.adv.advisory === true && refundClose.sent?.final === 'tesSUCCESS' && near(refundClose.delta, 2) && refundClose.gone, { tx: refundClose.sent?.hash })

  save()
  const fails = (results.tests as Array<{ pass: boolean }>).filter((t) => !t.pass).length
  console.log(`\n${results.tests.length - fails}/${results.tests.length} passed`)
  console.log(`issuer fallback: ${results.issuerFallback ? 'yes' : 'no'}`)
  await svc.close()
  await client.disconnect()
  if (fails) process.exitCode = 1
}

main().catch((e) => { console.error(e); save(); process.exit(1) })
