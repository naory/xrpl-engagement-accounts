// job-escrow@1 on XRPL Testnet. The co-signer runs in this process.
// Wallets come from the Testnet faucet. Seeds are never printed or written.
//
//   npm run demo:job-escrow
//
// The shipped template and policy stay as they are. This run builds an in-memory copy labelled
// demo-only (version 1.0.0-demo): 45s delivery, 110s client window, 20s ruling, 15s alert repeat.
// The production co-signer loads policies/*.json only and never sees this copy.
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import xrpl from 'xrpl'
import { localSigner, signStatement, type Statement, type Template } from '@eng/core'
import type { PolicyDoc } from '@eng/policy'
import {
  CosignerService, JobEscrowFlow, XrplLedgerSource, createServer, ledgerClock, lookupTx, resolveTestnetEndpoint, submitUntilValidated,
  type JobCast, type JobStepResult,
} from '../src/index.ts'
import { assertDemoNetwork } from './network-guard.ts'
import {
  ASF_DEFAULT_RIPPLE, accountInfo, buildCloseBatch, combine, currencyHex, currentLedger, hex, innerHashes, iou, memo, multisignBlob, sendSimple, serverFees, sleep, submit,
  type Fees, type SubmitResult,
} from '../src/xrpl-io.ts'

type Wallet = InstanceType<typeof xrpl.Wallet>
type Client = InstanceType<typeof xrpl.Client>
type Json = Record<string, unknown>

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const RIPPLE_ISSUER = 'rQhWct2fv4Vc4KRjRgMrxa8xPN9Zx9iLKV'
const CUR = currencyHex('RLUSD')
const SHIP_SECS = 45
const INSPECT_SECS = 110
const RULING_SECS = 20
const PRICE = '2.00'
const XRP_CAP = 50_000_000
let EXPLORER = 'https://testnet.xrpl.org/transactions/'
let liveFees: Fees = { base: 10, reserveBase: 1_000_000, inc: 200_000 }

const results: Json & { tests: Json[]; accounts: Record<string, string>; faucet: Record<string, string>; txs: Json[] } = {
  demo: 'job-escrow@1',
  startedAt: new Date().toISOString(), accounts: {}, faucet: {}, txs: [], tests: [],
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
  fs.writeFileSync(path.join(dir, `job-escrow-${String(results.startedAt).replace(/[:.]/g, '-')}.json`), JSON.stringify(results, null, 2))
}
function noted(label: string, r: SubmitResult): SubmitResult {
  results.txs.push({ label, hash: r.hash, final: r.final, explorer: `${EXPLORER}${r.hash}` })
  if (r.final !== 'tesSUCCESS') throw new Error(`${label} failed: ${r.final} (${r.hash})`)
  return r
}
const text = (s?: JobStepResult) => s ? [s.decision, s.failing?.join(','), s.final].filter(Boolean).join(' ') : 'missing'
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

function library(): { template: Template; policies: PolicyDoc[] } {
  const read = <T>(f: string) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')) as T
  const policy = read<PolicyDoc>('policies/job-escrow@1.0.0.json')
  policy.version = '1.0.0-demo'
  ;(policy as { description?: string }).description = 'DEMO ONLY. Shorter floors so a Testnet run can finish. The production co-signer never loads this copy.'
  policy.params!.minShipWindow = '30s'
  policy.params!.minInspectGap = '50s'
  policy.params!.rulingOverdueRepeat = '15s'
  const template = read<Template>('templates/job-escrow@1.json')
  template.timers!.shipBy.durationSecs = SHIP_SECS
  template.timers!.inspectBy.durationSecs = INSPECT_SECS
  template.timers!.rulingDueBy.durationSecs = RULING_SECS
  return { template, policies: [read<PolicyDoc>('policies/baseline@1.2.0.json'), policy] }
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

function stmt(signer: Wallet, type: string, engagementId: string, claim: Json, kind = 'INSPECTION') {
  const at = new Date().toISOString()
  return signStatement({
    v: 'eng.att/1', type, engagementId, subject: { item: 'job-1' }, claim,
    observedAt: at, issuedAt: at, nonce: `${type}-${Date.now()}-${signer.address.slice(1, 5)}`,
    attester: { account: signer.address, kind },
  }, signer)
}

/** dispute.refund: the arbiter rules for the client and signs with the client. The co-signer is not involved. */
async function settleRefund(client: Client, eng: string, cast: JobCast, issuer: string, fees: Fees): Promise<SubmitResult> {
  const lines = await client.request({ command: 'account_lines', account: eng, ledger_index: 'validated' })
  const balance = lines.result.lines.find((l) => l.account === issuer)?.balance ?? PRICE
  const seq = Number(((await accountInfo(client, eng))!.account_data as Json).Sequence)
  const tx = buildCloseBatch({
    eng, currency: CUR, issuer, payouts: [{ to: cast.client.address, value: balance }],
    deleteTo: cast.service.address, seq, lastLedgerSequence: (await currentLedger(client)) + 20,
    memos: [memo('eng/basis', 'dispute.refund')], fees, signatures: 2,
  })
  const r = await submit(client, combine([multisignBlob(cast.arbiter, tx), multisignBlob(cast.client, tx)]))
  results.txs.push({ label: 'JE4 dispute.refund', hash: r.hash, final: r.final, explorer: `${EXPLORER}${r.hash}` })
  return r
}

let apiBase = ''

async function startApi(svc: CosignerService, client: Client): Promise<ReturnType<typeof createServer>> {
  const server = createServer(svc, {
    submitTimeout: async (blob) => {
      await ensure(client)
      const hash = xrpl.hashes.hashSignedTx(blob)
      const sent = await submitUntilValidated({
        lookup: (h) => lookupTx(client, h),
        submit: async (b) => {
          const once = async () => {
            await ensure(client)
            return submit(client, b, { waitLedgers: 24 })
          }
          try { return await once() } catch (e) {
            if (!isSocket(e)) throw e
            await ensure(client, true)
            return once()
          }
        },
      }, blob, hash)
      return { hash: sent.hash, final: sent.final, validated: true }
    },
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  log(`timeout relay ${apiBase}`)
  return server
}

async function apiCall(method: string, pathname: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${apiBase}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({})) as Json
  return { status: res.status, json }
}

async function relayTimeout(client: Client, svc: CosignerService, f: JobEscrowFlow, kind: 'refund' | 'release', signer: Wallet, arbiter: Wallet, issuer: string): Promise<JobStepResult> {
  const id = f.engagementId
  const outcome = `default.${kind}` as const
  const notice = await retryCall(client, 'notice', () => svc.timeouts(id))
  if (!notice || notice.outcome !== outcome) return { step: outcome, decision: 'REFUSE', failing: ['NO_NOTICE'] }
  const proposed = await retryCall(client, 'proposal', () => apiCall('POST', `/v1/engagements/${encodeURIComponent(id)}/timeout/proposal`, { outcome }))
  const proposal = proposed.json.proposal as Json | undefined
  if (proposed.json.decision !== 'SIGN' || !proposal) {
    return { step: outcome, decision: 'REFUSE', failing: (proposed.json.failing as string[] | undefined) ?? ['NOT_DUE'] }
  }
  const tx = proposal.txJson as Json
  const hash = String(proposal.proposedTxHash)
  const partyPost = await retryCall(client, 'party signature', () => apiCall('POST', `/v1/engagements/${encodeURIComponent(id)}/timeout/signatures`, {
    proposedTxHash: hash, signerBlob: multisignBlob(signer, tx),
  }))
  if (partyPost.status !== 200 || partyPost.json.ready !== false) {
    return { step: outcome, decision: 'REFUSE', failing: [String(partyPost.json.error ?? 'PARTY_SIGNATURE')] }
  }
  const recordEng = svc.engagement(id)
  if (!recordEng) return { step: outcome, decision: 'REFUSE', failing: ['UNKNOWN'] }
  const arbiterLedger = await retryCall(client, 'arbiter snapshot', () => new XrplLedgerSource(client).snapshot({
    account: recordEng.account,
    assets: { RLUSD: { code: 'RLUSD', kind: 'IOU', currency: CUR, issuer, decimals: 6 } },
    accounts: [recordEng.parties.principal ?? '', recordEng.parties.cosigner ?? ''].filter(Boolean),
    credentialSubjects: [recordEng.account, recordEng.parties.principal ?? ''].filter(Boolean),
    disputeCredentialTypes: ['ENG/DISPUTE'],
    historySecs: 0,
  }))
  const verdict = await svc.verifyTimeout(id, {
    outcome, tx, builtAtLedger: Number(proposal.builtAtLedger), partyAccount: signer.address,
    statements: svc.statements(id), ledger: arbiterLedger,
  })
  if (!verdict.ok) return { step: outcome, decision: 'REFUSE', failing: [verdict.reason] }
  const sent = await retryCall(client, 'arbiter signature', () => apiCall('POST', `/v1/engagements/${encodeURIComponent(id)}/timeout/signatures`, {
    proposedTxHash: hash, signerBlob: multisignBlob(arbiter, tx),
  }))
  const txHash = String(sent.json.hash ?? '')
  const final = String(sent.json.final ?? sent.json.error ?? '')
  if (sent.status !== 200 || !txHash) return { step: outcome, decision: 'REFUSE', failing: [final || 'SUBMIT'] }
  results.txs.push({ label: outcome, hash: txHash, final, explorer: `${EXPLORER}${txHash}` })
  return { step: outcome, decision: 'SIGN', tx: txHash, final }
}

function amountValue(amt: unknown): string | undefined {
  if (typeof amt === 'string') return undefined
  if (amt && typeof amt === 'object' && typeof (amt as { value?: unknown }).value === 'string') return (amt as { value: string }).value
  return undefined
}

/** Payments inside a validated close, preferring the delivered amount of each inner transaction. */
async function payments(client: Client, hash: string): Promise<Array<{ to: string; value: string }>> {
  const outer = await lookupTx(client, hash)
  const raw = ((outer?.tx_json ?? outer) as Json | undefined)?.RawTransactions as Array<{ RawTransaction: Json }> | undefined
  const hashes = raw ? innerHashes({ RawTransactions: raw }) : []
  const txs = hashes.length ? (await Promise.all(hashes.map((h) => lookupTx(client, h)))).filter((t): t is Json => Boolean(t)) : [outer].filter((t): t is Json => Boolean(t))
  const out: Array<{ to: string; value: string }> = []
  for (const tx of txs) {
    const body = (tx.tx_json ?? tx) as Json
    if (body.TransactionType !== 'Payment' || typeof body.Destination !== 'string') continue
    const meta = tx.meta as Json | undefined
    const value = amountValue(meta?.delivered_amount) ?? amountValue(body.DeliverMax) ?? amountValue(body.Amount)
    if (value) out.push({ to: body.Destination, value })
  }
  return out
}

const deleted = async (client: Client, address: string) => (await retryCall(client, 'account_info', () => accountInfo(client, address))) === null

async function main(): Promise<void> {
  const url = await resolveTestnetEndpoint()
  const client = new xrpl.Client(url, { timeout: 60_000 })
  await client.connect()
  let networkId: 1 | 2
  try {
    networkId = await assertDemoNetwork(client)
  } catch (e) {
    await client.disconnect().catch(() => undefined)
    throw e
  }
  EXPLORER = networkId === 2 ? 'https://devnet.xrpl.org/transactions/' : 'https://testnet.xrpl.org/transactions/'
  log(`connected ${url} network_id=${networkId}`)
  const fees = liveFees = await serverFees(client)
  const clientW = await fund(client, 'client')
  const provider = await fund(client, 'provider')
  const verifier = await fund(client, 'verifier')
  const arbiter = await fund(client, 'arbiter')
  const accreditor = await fund(client, 'accreditor')
  const service = await fund(client, 'service')
  const cosigner = xrpl.Wallet.generate()
  results.accounts.cosigner = cosigner.address
  results.faucet.cosigner = 'not funded (signs only)'

  const cred = hex('ENG/ARBITER')
  noted('ENG/ARBITER create', await sendSimple(client, accreditor, { TransactionType: 'CredentialCreate', Account: accreditor.address, Subject: arbiter.address, CredentialType: cred }))
  noted('ENG/ARBITER accept', await sendSimple(client, arbiter, { TransactionType: 'CredentialAccept', Account: arbiter.address, Issuer: accreditor.address, CredentialType: cred }))

  let issuer = RIPPLE_ISSUER
  try {
    for (const w of [clientW, provider, service]) noted(`${w.address} trust`, await sendSimple(client, w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: iou(CUR, issuer, '1000000') }))
    const first = await buyRlusd(client, clientW, issuer, '8.00')
    if (!first.ok) throw new Error(first.reason)
  } catch (e) {
    const why = (e as Error).message.split('\n')[0]
    log(`Ripple Testnet RLUSD was not usable (${why}). Fell back to a run-created issuer.`)
    const created = await fund(client, 'run-created issuer')
    issuer = created.address
    noted('DefaultRipple', await sendSimple(client, created, { TransactionType: 'AccountSet', Account: created.address, SetFlag: ASF_DEFAULT_RIPPLE }))
    for (const w of [clientW, provider, service]) noted('fallback trust', await sendSimple(client, w, { TransactionType: 'TrustSet', Account: w.address, LimitAmount: iou(CUR, issuer, '1000000') }))
    noted('issue RLUSD', await sendSimple(client, created, { TransactionType: 'Payment', Account: created.address, Destination: clientW.address, Amount: iou(CUR, issuer, '12') }))
  }
  results.issuer = issuer

  const { template, policies } = library()
  const trust = { 'arbiter.accreditor': accreditor.address, 'rlusd.issuer': issuer }
  const svc = new CosignerService({ signer: localSigner(cosigner), source: new XrplLedgerSource(client), templates: [template], policies, trust })
  const api = await startApi(svc, client)
  const cast: JobCast = { issuer: service, client: clientW, provider, arbiter, accreditor, verifier, service, currency: CUR }
  const make = (label: string) => new JobEscrowFlow({
    client, svc, cast, fees, price: PRICE, timers: { shipBy: SHIP_SECS, inspectBy: INSPECT_SECS }, issuerAddress: issuer,
    log: (m) => log(`${label} ${m}`),
  })
  const openAt = async (f: JobEscrowFlow, account: Wallet) => {
    const step = await retryCall(client, 'open', async () => f.open(account, (await ledgerClock(client)).time))
    if (step.final !== 'tesSUCCESS') throw new Error(`open failed ${text(step)}`)
    return step
  }

  await topUp(client, service, 'service', JobEscrowFlow.precreateDrops(fees) * 6)
  const confirm = make('confirm')
  const refund = make('refund')
  const silent = make('silent')
  const failed = make('fail')
  const accounts = {
    confirm: await confirm.precreate(),
    refund: await refund.precreate(),
    silent: await silent.precreate(),
    fail: await failed.precreate(),
  }
  for (const [k, a] of Object.entries(accounts)) results.accounts[k] = a.address

  await openAt(confirm, accounts.confirm)
  const early = await retryCall(client, 'early refund', () => apiCall('POST', `/v1/engagements/${encodeURIComponent(confirm.engagementId)}/timeout/proposal`, { outcome: 'default.refund' }))
  const earlyFailing = (early.json.failing as string[] | undefined) ?? []
  record('JE5 refund', 'early refund is refused', 'REFUSE NOT_DUE', `${early.json.decision} ${earlyFailing.join(',')}`, early.json.decision === 'REFUSE' && earlyFailing.includes('NOT_DUE'))
  const stranger = xrpl.Wallet.generate()
  const unnamed = await svc.ingest(confirm.engagementId, stmt(stranger, 'inspection.certificate/1', confirm.engagementId, { result: 'pass' })).then(() => 'receipted', (e) => (e as Error).message)
  record('JE5 attester', 'a verifier who was not named is refused', 'NOT_A_PARTY', unnamed, /NOT_A_PARTY/.test(unnamed))

  await openAt(silent, accounts.silent)
  const passed = await retryCall(client, 'pass', () => silent.certificate('pass'))
  record('JE3 certificate', 'named verifier passes', 'RECEIPTED', text(passed), passed.final === 'RECEIPTED')

  await openAt(failed, accounts.fail)
  const failCert = await retryCall(client, 'fail', () => failed.certificate('fail'))
  record('JE4 certificate', 'named verifier fails', 'RECEIPTED', text(failCert), failCert.final === 'RECEIPTED')
  const ruling = await retryCall(client, 'ruling', () => svc.ingest(failed.engagementId, stmt(arbiter, 'party.ruling/1', failed.engagementId, { outcome: 'refund' }, 'ARBITER'))).then(() => 'receipted', (e) => (e as Error).message)
  record('JE4 ruling', 'a failed certificate opens a case', 'receipted', ruling, ruling === 'receipted')

  await openAt(refund, accounts.refund)

  log(`waiting ${INSPECT_SECS + 8}s for the delivery deadline and the client window`)
  await sleep((INSPECT_SECS + 8) * 1000)
  await waitAged(client, [accounts.confirm.address, accounts.refund.address, accounts.silent.address, accounts.fail.address])

  const confirmed = await retryCall(client, 'release.confirm', () => confirm.releaseConfirm())
  const confirmPaid = confirmed.tx ? await payments(client, confirmed.tx) : []
  const toProvider = confirmPaid.find((p) => p.to === provider.address)
  const toFee = confirmPaid.find((p) => p.to === service.address)
  const goneConfirm = await deleted(client, accounts.confirm.address)
  record('JE1', 'verifier passes and the client confirms', 'provider gets 1.99, fee 0.01, account deleted', `${text(confirmed)} provider=${toProvider?.value ?? 'none'} fee=${toFee?.value ?? 'none'} deleted=${goneConfirm}`, confirmed.decision === 'SIGN' && confirmed.final === 'tesSUCCESS' && Number(toProvider?.value) === 1.99 && Number(toFee?.value) === 0.01 && goneConfirm, { tx: confirmed.tx })

  const refunded = await relayTimeout(client, svc, refund, 'refund', clientW, arbiter, issuer)
  const refundPaid = refunded.tx ? await payments(client, refunded.tx) : []
  const toClient = refundPaid.find((p) => p.to === clientW.address)
  const goneRefund = await deleted(client, accounts.refund.address)
  record('JE2', 'no certificate by the deadline', 'client gets the full 2.00 refund and the account is deleted', `${text(refunded)} client=${toClient?.value ?? 'none'} deleted=${goneRefund}`, refunded.decision === 'SIGN' && refunded.final === 'tesSUCCESS' && Number(toClient?.value) === 2 && goneRefund, { tx: refunded.tx })

  const released = await relayTimeout(client, svc, silent, 'release', provider, arbiter, issuer)
  const releasePaid = released.tx ? await payments(client, released.tx) : []
  const silentProvider = releasePaid.find((p) => p.to === provider.address)
  const goneSilent = await deleted(client, accounts.silent.address)
  record('JE3', 'passed, client silent', 'provider is paid 1.99 after the window and the account is deleted', `${text(released)} provider=${silentProvider?.value ?? 'none'} deleted=${goneSilent}`, released.decision === 'SIGN' && released.final === 'tesSUCCESS' && Number(silentProvider?.value) === 1.99 && goneSilent, { tx: released.tx })

  const notice = await retryCall(client, 'fail notice', () => svc.timeouts(failed.engagementId))
  const blocked = await retryCall(client, 'fail proposal', () => apiCall('POST', `/v1/engagements/${encodeURIComponent(failed.engagementId)}/timeout/proposal`, { outcome: 'default.release' }))
  const blockedFailing = (blocked.json.failing as string[] | undefined) ?? []
  const alert = await retryCall(client, 'overdue', () => svc.overdue(failed.engagementId))
  record('JE4 release', 'a failed verification does not release, and the dispute is open', 'no release notice, REFUSE AWAITING_RULING, RULING_OVERDUE', `notice=${notice?.outcome ?? 'none'} ${blocked.json.decision} ${blockedFailing.join(',')} alert=${alert?.alert ?? 'none'}`, !notice && blocked.json.decision === 'REFUSE' && blockedFailing.includes('AWAITING_RULING') && alert?.alert === 'RULING_OVERDUE')

  // The ruling was a refund: the arbiter and the client settle it, so the failed deal's account does not stay funded.
  const settled = await retryCall(client, 'dispute.refund', () => settleRefund(client, accounts.fail.address, cast, issuer, fees))
  const refundedFail = (await payments(client, settled.hash)).find((p) => p.to === clientW.address)
  const goneFail = await deleted(client, accounts.fail.address)
  record('JE4 refund', 'the arbiter rules a refund and signs with the client', 'client gets the full 2.00 refund and the account is deleted', `${settled.final} client=${refundedFail?.value ?? 'none'} deleted=${goneFail}`, settled.final === 'tesSUCCESS' && Number(refundedFail?.value) === 2 && goneFail, { tx: settled.hash })

  save()
  const fails = (results.tests as Array<{ pass: boolean }>).filter((t) => !t.pass).length
  console.log(`\n${results.tests.length - fails}/${results.tests.length} passed`)
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await svc.close()
  await client.disconnect()
  if (fails) process.exitCode = 1
}

main().catch((e) => { console.error(e); save(); process.exit(1) })
