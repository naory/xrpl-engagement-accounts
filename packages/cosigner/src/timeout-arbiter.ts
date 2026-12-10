// Independent checks an arbiter runs before it signs a live timeout (spec §3.4).
// The ledger argument is the arbiter's own validated read. The co-signer's notice is not trusted.
import { accountKeyAuthorized, checkAttesterStatement, parseAmount, verifyStatement, type AttesterRegistry, type Statement, type Template } from '@eng/core'
import { decide, type EngagementRecord, type LedgerSnapshot, type PolicyDoc } from '@eng/policy'
import { unhex } from './xrpl-io.ts'

type Json = Record<string, unknown>

export interface PresentedReceipt {
  statement: Statement
  /** Signed cosigner.receipt/1. claim.receivedAt is the receipt time. */
  receipt: Statement
}

export interface ArbiterTimeoutInput {
  outcome: 'default.refund' | 'default.release'
  record: EngagementRecord
  template: Template
  layers: PolicyDoc[]
  /** The arbiter's own snapshot. */
  ledger: LedgerSnapshot
  tx: Json
  builtAtLedger: number
  /** Statements the arbiter verified itself. A presented shipment is included here so decide() can see it. */
  statements: Statement[]
  /** Buyer-presented party.dispute/1 plus its receipt. Blocks release only together with the bond on this ledger. */
  presentedDispute?: PresentedReceipt | null
  /** The party that already signed. Either party is allowed; the payout is still checked for the winner. */
  partyAccount: string
  /**
   * Receipt anchors so a shipment receipted inside its window still counts later.
   * `type` lets the arbiter refuse a presented set that leaves out a receipted delivery proof.
   */
  receipted?: ReadonlyMap<string, { receivedAt: string; attesterIsParty: boolean; signerPublicKey?: string; type?: string }>
  /** The same registry register and ingest use. Absent skips the slot rule. */
  attesters?: AttesterRegistry
  /** Forward-only: a listed account fails check 5 for statements not receipted before it was listed. */
  attesterDeny?: readonly string[]
}

export type ArbiterTimeoutResult = { ok: true } | { ok: false; check: number; reason: string }

const refuse = (check: number, reason: string): ArbiterTimeoutResult => ({ ok: false, check, reason })

function memo(tx: Json, type: string): string | undefined {
  for (const m of (tx.Memos as Array<{ Memo?: { MemoType?: string; MemoData?: string } }>) ?? []) {
    if (unhex(m.Memo?.MemoType) === type) return unhex(m.Memo?.MemoData)
  }
  return undefined
}

function param(layers: PolicyDoc[], name: string): unknown {
  return [...layers].reverse().map((l) => (l.params as Record<string, unknown> | undefined)?.[name]).find((v) => v !== undefined)
}

/** Price plus the policy's minimum dispute bond, in the deal asset's minor units. */
function bonded(record: EngagementRecord, layers: PolicyDoc[], ledger: LedgerSnapshot): boolean {
  const code = record.asset ?? record.amount?.asset
  const asset = layers.flatMap((l) => Object.values(l.assets ?? {})).find((a) => a.code === code)
  if (!asset || typeof record.amount?.value !== 'string') return false
  const bond = param(layers, 'minDisputeBond')
  let need
  try {
    need = parseAmount(record.amount.value, asset)
    if (typeof bond === 'string') need = need.add(parseAmount(bond, asset))
  } catch { return false }
  const raw = ledger.balances[record.account]?.[asset.code]
  if (typeof raw !== 'string') return false
  try { return parseAmount(raw, asset).cmp(need) >= 0 } catch { return false }
}

function receiptTime(receipt: Statement): number {
  const at = (receipt.claim as { receivedAt?: unknown } | undefined)?.receivedAt
  return typeof at === 'string' ? Date.parse(at) : Number.NaN
}

/**
 * A receipted delivery proof is checked against the key that signed it when it was receipted, not against the
 * attester's keys today: a carrier that later rotates its RegularKey or disables its master key must not make
 * a genuine proof fail check 5, which a party cannot then leave out (DELIVERY_PROOF_WITHHELD). An anchor that
 * recorded no signer key falls back to the master account or the key authorized on this ledger.
 */
function proofKeyAuthorized(ledger: LedgerSnapshot, input: ArbiterTimeoutInput, s: Statement, account: string, signerAddress: string): boolean {
  const anchor = s?.id ? input.receipted?.get(s.id) : undefined
  if (anchor && !anchor.attesterIsParty) {
    if (anchor.signerPublicKey != null) return anchor.signerPublicKey === s.proof?.publicKey
    if (signerAddress === account) return true
  }
  return keyAuthorized(ledger, account, signerAddress)
}

/** Same rule as the policy pipeline: master key unless it is disabled, or the account's current RegularKey. */
function keyAuthorized(ledger: LedgerSnapshot, account: string, signerAddress: string): boolean {
  return accountKeyAuthorized(account, signerAddress, ledger.accounts[account])
}

/**
 * A buyer-presented dispute blocks release only when the receipt is the co-signer's receipt of that
 * exact statement. A self-signed or unbound receipt does not.
 */
function receiptedDispute(record: EngagementRecord, ledger: LedgerSnapshot, presented: PresentedReceipt | null | undefined, inspect: number): boolean {
  if (!presented) return false
  const dispute = presented.statement
  const receipt = presented.receipt
  const principal = record.parties.principal
  const cosigner = record.parties.cosigner
  if (!principal || !cosigner) return false
  if (dispute.type !== 'party.dispute/1' || dispute.engagementId !== record.engagementId || dispute.attester.account !== principal) return false
  const disputeSigned = verifyStatement(dispute)
  if (!disputeSigned.ok || !keyAuthorized(ledger, principal, disputeSigned.signerAddress)) return false
  const subjectId = (receipt.subject as { statementId?: unknown } | undefined)?.statementId
  if (receipt.type !== 'cosigner.receipt/1' || receipt.engagementId !== record.engagementId || receipt.attester.account !== cosigner || subjectId !== dispute.id) return false
  const receiptSigned = verifyStatement(receipt)
  if (!receiptSigned.ok || !keyAuthorized(ledger, cosigner, receiptSigned.signerAddress)) return false
  return receiptTime(receipt) <= inspect
}

/**
 * The nine checks. A receipted dispute blocks `default.release` only when this ledger also holds
 * at least the price plus the minimum dispute bond.
 */
export function verifyArbiterTimeout(input: ArbiterTimeoutInput): ArbiterTimeoutResult {
  const { outcome, record, template, layers, ledger, tx, statements, partyAccount } = input
  const account = record.account
  const state = ledger.accounts[account]
  if (!state?.exists) return refuse(1, 'the engagement account is not on the arbiter ledger')

  const proof = template.deliveryProof
  // A party presents the statements. Leaving out a receipted delivery proof (a fail, to get the
  // refund; a pass, to block the release) would change the outcome, so every receipted one must be here.
  if (proof && input.receipted) {
    const presented = new Set(statements.map((s) => s.id))
    for (const [id, anchor] of input.receipted) {
      if (anchor.type === proof.statementType && !presented.has(id)) return refuse(5, 'DELIVERY_PROOF_WITHHELD')
    }
  }
  if (input.attesters) {
    for (const s of statements) {
      const attester = s?.attester?.account
      if (typeof attester !== 'string') continue
      // Forward-only, as at ingest: a statement receipted before the account was listed still counts.
      const deny = s?.id && input.receipted?.has(s.id) ? [] : input.attesterDeny ?? []
      const named = Object.values(record.attesters ?? {}).some((terms) => terms.accounts?.includes(attester))
      const proofType = Boolean(proof && s.type === proof.statementType)
      if (!named && !proofType && !deny.includes(attester)) continue
      const verdict = checkAttesterStatement(record, template, input.attesters, attester, s.type, deny)
      if (!verdict.ok) {
        return refuse(5, verdict.code === 'NOT_A_PARTY'
          ? `NOT_A_PARTY: ${attester}`
          : `a ${s.type} does not verify for a named ${proof?.attester ?? 'attester'} attester`)
      }
    }
  }
  if (proof?.passField) {
    const named = new Set(record.attesters?.[proof.attester]?.accounts ?? [])
    for (const s of statements) {
      if (s.type !== proof.statementType) continue
      const v = verifyStatement(s)
      if (!v.ok || !named.has(s.attester.account) || !proofKeyAuthorized(ledger, input, s, s.attester.account, v.signerAddress)) continue
      const claim = s.claim as Record<string, unknown> | undefined
      if (!claim || claim[proof.passField] !== proof.passValue) return refuse(5, 'VERIFICATION_FAILED')
    }
  }

  const decision = decide({
    stage: outcome, proposedTx: tx, engagement: record, template, layers, mandate: null,
    statements, ledger, inflight: [], receipted: input.receipted, attesterRegistry: input.attesters,
  })
  if (decision.decision !== 'SIGN') return refuse(2, decision.failing.join(',') || 'REFUSE')

  const closeMs = Date.parse(ledger.closeTime)
  const deadline = Date.parse(outcome === 'default.refund' ? (record.timers?.shipBy ?? '') : (record.timers?.inspectBy ?? ''))
  if (Number.isNaN(closeMs) || Number.isNaN(deadline) || closeMs <= deadline) return refuse(3, 'the deadline has not passed on the arbiter ledger')

  if (outcome === 'default.release') {
    const principal = record.parties.principal
    const inspect = Date.parse(record.timers?.inspectBy ?? '')
    const credentialType = param(layers, 'disputeCredentialType')
    const disputeType = typeof credentialType === 'string' ? credentialType : 'ENG/DISPUTE'
    const onLedger = ledger.credentials.some((c) => {
      if (c.type !== disputeType || c.subject !== account || c.issuer !== principal || typeof c.createdAt !== 'string') return false
      const created = Date.parse(c.createdAt)
      if (Number.isNaN(created) || created > inspect) return false
      // Same expiry rule as credentialExists: a past Expiration does not count.
      if (c.expiration != null && Date.parse(c.expiration) <= Date.parse(ledger.closeTime)) return false
      return true
    })
    const held = bonded(record, layers, ledger)
    if ((onLedger && held) || (receiptedDispute(record, ledger, input.presentedDispute, inspect) && held)) return refuse(4, 'DISPUTE_OPEN')
  }

  if (!proof) return refuse(5, 'the template declares no deliveryProof')
  const attesters = new Set(record.attesters?.[proof.attester]?.accounts ?? [])
  for (const s of statements) {
    if (s.type !== proof.statementType) continue
    const v = verifyStatement(s)
    if (!v.ok || !attesters.has(s.attester.account) || !proofKeyAuthorized(ledger, input, s, s.attester.account, v.signerAddress)) return refuse(5, `a ${proof.statementType} does not verify for a named ${proof.attester} attester`)
  }

  const allowed = new Set([record.parties.principal, record.parties.counterparty, record.fee?.to].filter((a): a is string => typeof a === 'string'))
  const inners = ((tx.RawTransactions ?? []) as Array<{ RawTransaction?: Json }>).map((r) => r.RawTransaction ?? {})
  for (const inner of inners) {
    if (inner.TransactionType !== 'Payment' || inner.Account !== account) continue
    if (!allowed.has(String(inner.Destination))) return refuse(6, 'a payout is not to a party or the fee account')
  }

  const seq = state.sequence
  if (typeof seq !== 'number' || Number(tx.Sequence) !== seq) return refuse(7, 'the outer Sequence is not the validated account Sequence')
  if (inners.some((inner, i) => Number(inner.Sequence) !== seq + 1 + i)) return refuse(7, 'an inner Sequence is not the next account Sequence')

  const window = Number(param(layers, 'maxLedgerWindow') ?? 30)
  const maxAge = Number(param(layers, 'proposalMaxAge') ?? 20)
  const lls = Number(tx.LastLedgerSequence)
  if (!(lls > ledger.index && lls <= ledger.index + window && ledger.index - input.builtAtLedger <= maxAge)) {
    return refuse(8, 'the proposal is not inside its ledger window')
  }

  if (memo(tx, 'eng/basis') !== outcome) return refuse(9, 'the basis memo is not this outcome')
  const sets = template.outcomes[outcome]?.signers ?? []
  const roleOf = (addr: string) => Object.entries(record.parties).find(([, a]) => a === addr)?.[0]
  const partyRole = roleOf(partyAccount)
  const arbiterRole = roleOf(record.parties.arbiter ?? '')
  const inSet = partyRole && sets.some((set) => set.includes(partyRole) && (!arbiterRole || set.includes(arbiterRole)))
  if (!inSet) return refuse(9, 'the signing party is not in a signer set for this outcome')
  return { ok: true }
}
