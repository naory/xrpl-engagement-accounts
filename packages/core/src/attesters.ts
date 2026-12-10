// Attester slots. One directory of JSON files, read by the template check, the co-signer
// and the arbiter's delivery check. Statement types stay in the policy registry: this module
// receives that list and does not import @eng/policy.
import fs from 'node:fs'
import path from 'node:path'
import { isValidClassicAddress } from 'ripple-address-codec'
import { documentHash } from './statement.ts'

const SLOT_NAME = /^[a-z][a-zA-Z0-9]*$/
const KIND_NAME = /^[A-Z][A-Z0-9_]*$/
const STATEMENT_TYPE = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+\/\d+$/
/** Template role names. A slot may not use one. `member` is a role kind on group templates. */
const ROLE_NAMES = new Set(['principal', 'counterparty', 'arbiter', 'cosigner', 'owner', 'agent', 'member'])
const CLASSES = new Set(['delivery', 'gate'])
const CREDENTIALS = new Set(['none', 'expiry-if-present', 'required'])
const STATUSES = new Set(['active', 'deprecated'])
const FIELDS = new Set(['slot', 'class', 'kind', 'statementTypes', 'credential', 'mayBeParty', 'status'])

export type AttesterClass = 'delivery' | 'gate'
export type AttesterCredentialMode = 'none' | 'expiry-if-present' | 'required'
export type AttesterStatus = 'active' | 'deprecated'
export type SelfAttest = 'never' | 'corroborate' | 'always'

export interface AttesterSlot {
  slot: string
  class: AttesterClass
  /** Absent only when `credential` is `none`. `APPROVER` derives `ENG/APPROVER`; every other kind derives `ENG/ATTESTER/<kind>`. */
  kind?: string
  statementTypes: string[]
  credential: AttesterCredentialMode
  mayBeParty: boolean
  status: AttesterStatus
}

export interface AttesterRegistry {
  slots: Record<string, AttesterSlot>
}

export interface AttesterRegistryOptions {
  /** Statement-type registry keys. Every slot type must be one of these. */
  statementTypes?: readonly string[]
  /** selfAttest for those types. A delivery slot may list only `never`, and cannot set `mayBeParty`. */
  selfAttest?: Readonly<Record<string, SelfAttest>>
}

export interface DeliveryProofTerms {
  attester?: unknown
  statementType?: unknown
  credentialType?: unknown
}

export interface AttesterTemplateView {
  roles?: Record<string, unknown>
  deliveryProof?: DeliveryProofTerms
}

export interface AttesterAccountTerms {
  accounts?: unknown
  types?: unknown
}

export interface AttesterTermsRecord {
  parties?: Record<string, unknown>
  attesters?: Record<string, AttesterAccountTerms> | null
  fee?: { to?: unknown }
  deleteTo?: unknown
  trust?: Record<string, unknown>
}

export interface AttesterCredentialView {
  issuer: string
  subject: string
  type: string
  accepted: boolean
  expiration?: string | null
}

export interface AttesterLedgerView {
  closeTime: string
  credentials: readonly AttesterCredentialView[]
  /** `record.trust["attester.accreditor"]`. */
  accreditor?: unknown
}

export type AttesterTermsResult =
  | { ok: true }
  | { ok: false; code: 'INVALID_TERMS'; reason: string }
  | { ok: false; code: 'NOT_ACCREDITED'; reason: string }
  /** A slot's credential is `required` and the caller has not passed a ledger yet. Not an error code. */
  | { ok: false; code: 'READ_LEDGER' }

export type AttesterStatementResult =
  | { ok: true }
  | { ok: false; code: 'NOT_A_PARTY' | 'TYPE_NOT_ALLOWED'; reason: string }

export type DeliveryProofResult =
  | { ok: true }
  | { ok: false; message: string }

function fail(file: string, message: string): never {
  throw new Error(`attesters/${file}: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** `ENG/APPROVER` for kind `APPROVER`. `ENG/ATTESTER/<kind>` otherwise. `none` has no credential type. */
export function attesterCredentialType(entry: AttesterSlot): string | undefined {
  if (entry.credential === 'none') return undefined
  if (entry.kind === 'APPROVER') return 'ENG/APPROVER'
  return entry.kind ? `ENG/ATTESTER/${entry.kind}` : undefined
}

function readSlot(file: string, raw: unknown, opts: AttesterRegistryOptions): AttesterSlot {
  if (!isRecord(raw)) fail(file, 'expected an object')
  for (const key of Object.keys(raw)) if (!FIELDS.has(key)) fail(file, `unknown field ${JSON.stringify(key)}`)
  const slot = raw.slot
  if (typeof slot !== 'string' || !SLOT_NAME.test(slot)) fail(file, `slot ${JSON.stringify(slot ?? null)} is not a slot name`)
  if (ROLE_NAMES.has(slot)) fail(file, `slot ${JSON.stringify(slot)} is a template role`)
  if (!CLASSES.has(String(raw.class))) fail(file, `class ${JSON.stringify(raw.class ?? null)} is not "delivery" or "gate"`)
  if (!CREDENTIALS.has(String(raw.credential))) fail(file, `credential ${JSON.stringify(raw.credential ?? null)} is not none, expiry-if-present, or required`)
  if (!STATUSES.has(String(raw.status))) fail(file, `status ${JSON.stringify(raw.status ?? null)} is not active or deprecated`)
  if (typeof raw.mayBeParty !== 'boolean') fail(file, 'mayBeParty must be true or false')
  const credential = raw.credential as AttesterCredentialMode
  const kind = raw.kind
  if (credential === 'none') {
    if (kind !== undefined) fail(file, 'kind is only set when credential is not none')
  } else if (typeof kind !== 'string' || !KIND_NAME.test(kind)) {
    fail(file, `kind ${JSON.stringify(kind ?? null)} is not an attester kind`)
  }
  if (!Array.isArray(raw.statementTypes) || raw.statementTypes.length === 0) fail(file, 'statementTypes must list at least one type')
  const statementTypes: string[] = []
  for (const type of raw.statementTypes) {
    if (typeof type !== 'string' || !STATEMENT_TYPE.test(type)) fail(file, `statement type ${JSON.stringify(type ?? null)} is not type/version`)
    if (statementTypes.includes(type)) fail(file, `statement type ${JSON.stringify(type)} is listed twice`)
    if (opts.statementTypes && !opts.statementTypes.includes(type)) fail(file, `statement type ${JSON.stringify(type)} is not in the statement registry`)
    statementTypes.push(type)
  }
  const entry: AttesterSlot = {
    slot,
    class: raw.class as AttesterClass,
    ...(typeof kind === 'string' ? { kind } : {}),
    statementTypes,
    credential,
    mayBeParty: raw.mayBeParty,
    status: raw.status as AttesterStatus,
  }
  if (entry.class === 'delivery' && entry.mayBeParty) fail(file, 'a delivery slot cannot set mayBeParty true')
  if (entry.class === 'delivery' && opts.selfAttest) {
    for (const type of statementTypes) {
      const rule = opts.selfAttest[type]
      if (rule !== 'never') fail(file, `${type} is not a delivery proof (selfAttest ${JSON.stringify(rule ?? null)})`)
    }
  }
  return entry
}

/** Load `attesters/*.json`. `deny.json` is the deny-list, not a slot. There is no alias field. */
export function loadAttesterRegistry(dir: string, opts: AttesterRegistryOptions = {}): AttesterRegistry {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`attester registry not found: ${dir}`)
  const slots: Record<string, AttesterSlot> = {}
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'deny.json').sort()) {
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
    } catch (e) {
      fail(name, e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message)
    }
    const entry = readSlot(name, raw, opts)
    if (slots[entry.slot]) fail(name, `slot ${JSON.stringify(entry.slot)} is already registered`)
    slots[entry.slot] = entry
  }
  if (Object.keys(slots).length === 0) throw new Error(`attester registry ${dir} has no slots`)
  return { slots }
}

export interface AttesterRegistryDrift {
  slot: string
  pinned: string
  /** `documentHash` of the loaded slot, or `"missing"` when that slot file is gone. */
  current: string | 'missing'
}

/**
 * A deal's pinned attester hashes against the loaded registry. The hash is `documentHash` of the slot
 * object, the same hash stored at register. No pin map (a legacy deal) is no drift. Does not throw.
 */
export function attesterRegistryDrift(pinned: Record<string, string> | undefined, registry: AttesterRegistry): AttesterRegistryDrift[] {
  if (pinned == null || typeof pinned !== 'object' || Array.isArray(pinned)) return []
  const slots = registry?.slots ?? {}
  const out: AttesterRegistryDrift[] = []
  for (const slot of Object.keys(pinned).sort()) {
    const hash = pinned[slot]
    if (typeof hash !== 'string') continue
    const entry = slots[slot]
    if (!entry) {
      out.push({ slot, pinned: hash, current: 'missing' })
      continue
    }
    const current = documentHash(entry)
    if (current !== hash) out.push({ slot, pinned: hash, current })
  }
  return out
}

/** Deployment deny-list. Missing file means nobody is denied. Accounts are classic addresses, with no duplicates. */
export function loadAttesterDenyList(dir: string): string[] {
  const file = path.join(dir, 'deny.json')
  if (!fs.existsSync(file)) return []
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    fail('deny.json', e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message)
  }
  if (!isRecord(raw)) fail('deny.json', 'expected an object')
  for (const key of Object.keys(raw)) if (key !== 'accounts') fail('deny.json', `unknown field ${JSON.stringify(key)}`)
  if (!Array.isArray(raw.accounts)) fail('deny.json', 'accounts must be an array')
  const accounts: string[] = []
  for (const account of raw.accounts) {
    if (typeof account !== 'string' || !isValidClassicAddress(account)) fail('deny.json', `${JSON.stringify(account ?? null)} is not a classic address`)
    if (accounts.includes(account)) fail('deny.json', `${account} is listed twice`)
    accounts.push(account)
  }
  return accounts
}

function activeDelivery(registry: AttesterRegistry, slot: unknown): AttesterSlot | undefined {
  if (typeof slot !== 'string') return undefined
  const entry = registry.slots[slot]
  if (!entry || entry.class !== 'delivery' || entry.status !== 'active') return undefined
  return entry
}

/**
 * The template's delivery proof against the registry: an active delivery slot, a statement type
 * that slot lists, and that slot's credential type. The first failure is the message.
 */
export function checkDeliveryProof(proof: DeliveryProofTerms, registry: AttesterRegistry, statementTypes: readonly string[]): DeliveryProofResult {
  const entry = activeDelivery(registry, proof.attester)
  if (!entry || entry.mayBeParty) return { ok: false, message: `deliveryProof.attester: ${JSON.stringify(proof.attester ?? null)} is not an attester slot` }
  const known = new Set(statementTypes)
  if (typeof proof.statementType !== 'string' || !known.has(proof.statementType)) {
    return { ok: false, message: `deliveryProof.statementType: ${JSON.stringify(proof.statementType ?? null)} is not in the registry` }
  }
  if (!entry.statementTypes.includes(proof.statementType)) {
    return { ok: false, message: `deliveryProof.statementType: ${JSON.stringify(proof.statementType)} is not a statement type of slot ${JSON.stringify(entry.slot)}` }
  }
  const credential = attesterCredentialType(entry)
  if (proof.credentialType !== credential) {
    return { ok: false, message: `deliveryProof.credentialType: ${JSON.stringify(proof.credentialType ?? null)} is not ${credential} for slot ${JSON.stringify(entry.slot)}` }
  }
  return { ok: true }
}

function invalid(reason: string): AttesterTermsResult {
  return { ok: false, code: 'INVALID_TERMS', reason }
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return undefined
  return value as string[]
}

function forbiddenAccounts(record: AttesterTermsRecord): Set<string> {
  const out = new Set<string>()
  for (const value of Object.values(record.parties ?? {})) if (typeof value === 'string') out.add(value)
  if (typeof record.fee?.to === 'string') out.add(record.fee.to)
  if (typeof record.deleteTo === 'string') out.add(record.deleteTo)
  return out
}

function roleKind(role: unknown): string | undefined {
  if (role === null || typeof role !== 'object' || Array.isArray(role)) return undefined
  const kind = (role as { kind?: unknown }).kind
  return typeof kind === 'string' ? kind : undefined
}

/**
 * Who a `mayBeParty` slot may still name: the template's owner or principal account, and `deleteTo`.
 * Agent, cosigner, counterparty, arbiter, `fee.to`, and every other role stay refused.
 * `fee.to` stays refused when it is also `deleteTo`. An account that fills any other role stays refused.
 */
export function mayBePartyAccount(record: AttesterTermsRecord, template: AttesterTemplateView, account: string): boolean {
  if (typeof record.fee?.to === 'string' && record.fee.to === account) return false
  const parties = record.parties ?? {}
  let ownerOrPrincipal = false
  let otherRole = false
  for (const [name, role] of Object.entries(template.roles ?? {})) {
    if (parties[name] !== account) continue
    const kind = roleKind(role)
    if (kind === 'owner' || kind === 'principal') ownerOrPrincipal = true
    else otherRole = true
  }
  if (otherRole) return false
  if (ownerOrPrincipal) return true
  return typeof record.deleteTo === 'string' && record.deleteTo === account
}

function credentialHeld(ledger: AttesterLedgerView, issuer: string, subject: string, type: string): boolean {
  const now = Date.parse(ledger.closeTime)
  return ledger.credentials.some((c) => {
    if (c.issuer !== issuer || c.subject !== subject || c.type !== type || !c.accepted) return false
    if (c.expiration == null) return true
    const exp = Date.parse(c.expiration)
    return !Number.isNaN(exp) && exp > now
  })
}

/**
 * Register-time attester rules. `READ_LEDGER` means a slot requires a credential and `ledger` was omitted:
 * the caller reads the ledger and calls again. It is not an error to throw.
 */
export function checkAttesterTerms(
  record: AttesterTermsRecord,
  template: AttesterTemplateView,
  registry: AttesterRegistry,
  statementTypes: readonly string[],
  ledger?: AttesterLedgerView,
): AttesterTermsResult {
  if (record.attesters != null && !isRecord(record.attesters)) return invalid('record.attesters must be an object')
  const roles = template.roles ?? {}
  const parties = record.parties ?? {}
  const forbidden = forbiddenAccounts(record)
  const attesters = record.attesters ?? {}
  let needsLedger = false
  for (const slot of Object.keys(attesters).sort()) {
    if (roles[slot]) return invalid(`record.attesters.${slot} is a template role`)
    if (Object.prototype.hasOwnProperty.call(parties, slot)) return invalid(`record.attesters.${slot} is a party on the record`)
    const entry = registry.slots[slot]
    if (!entry || entry.status !== 'active') return invalid(`record.attesters.${slot} is not an active attester slot`)
    const accounts = stringList(attesters[slot]?.accounts)
    if (!accounts || accounts.length === 0) return invalid(`record.attesters.${slot}.accounts must name at least one account`)
    const seen = new Set<string>()
    for (const account of accounts) {
      if (seen.has(account)) return invalid(`record.attesters.${slot}.accounts lists ${account} more than once`)
      seen.add(account)
      if (!isValidClassicAddress(account)) return invalid(`record.attesters.${slot}.accounts ${JSON.stringify(account)} is not a classic address`)
      // A delivery slot never skips. A gate slot with mayBeParty skips only for mayBePartyAccount.
      const exempt = entry.class !== 'delivery' && entry.mayBeParty && mayBePartyAccount(record, template, account)
      if (forbidden.has(account) && !exempt) return invalid(`record.attesters.${slot} account ${account} is a party, the fee account, or deleteTo`)
    }
    if (attesters[slot]?.types !== undefined) {
      const types = stringList(attesters[slot]?.types)
      const allowed = new Set(entry.statementTypes)
      if (!types || types.some((type) => !allowed.has(type))) return invalid(`record.attesters.${slot}.types is not a subset of the slot's statement types`)
    }
    if (entry.credential === 'required') needsLedger = true
  }
  if (template.deliveryProof) {
    const proof = checkDeliveryProof(template.deliveryProof, registry, statementTypes)
    if (!proof.ok) return invalid(proof.message)
  }
  if (!needsLedger) return { ok: true }
  if (!ledger) return { ok: false, code: 'READ_LEDGER' }
  const accreditor = ledger.accreditor
  if (typeof accreditor !== 'string' || !isValidClassicAddress(accreditor)) {
    return { ok: false, code: 'NOT_ACCREDITED', reason: 'record.trust["attester.accreditor"] must name the issuer of a required attester credential' }
  }
  for (const slot of Object.keys(attesters).sort()) {
    const entry = registry.slots[slot]
    if (!entry || entry.credential !== 'required') continue
    const type = attesterCredentialType(entry)
    if (!type) return { ok: false, code: 'NOT_ACCREDITED', reason: `slot ${slot} requires a credential but has no credential type` }
    for (const account of stringList(attesters[slot]?.accounts) ?? []) {
      if (!credentialHeld(ledger, accreditor, account, type)) {
        return { ok: false, code: 'NOT_ACCREDITED', reason: `${account} has no accepted unexpired ${type} credential from ${accreditor}` }
      }
    }
  }
  return { ok: true }
}

/** Types this account may sign. A missing `types` list is the registry entry's `statementTypes`. Undefined when the account is not named. */
export function effectiveAttesterTypes(record: AttesterTermsRecord, registry: AttesterRegistry, account: string): string[] | undefined {
  const slots = Object.entries(record.attesters ?? {}).filter(([, terms]) => stringList(terms?.accounts)?.includes(account))
  if (slots.length === 0) return undefined
  const out = new Set<string>()
  for (const [name, terms] of slots) {
    const listed = terms?.types !== undefined ? stringList(terms.types) ?? [] : registry.slots[name]?.statementTypes ?? []
    for (const type of listed) out.add(type)
  }
  return [...out]
}

/**
 * Whether a named account may sign this type. An account that is also a party of the deal (a gate slot with
 * `mayBeParty` can name the owner or principal) is held to its slot types only for types some registry slot
 * signs: its own party statements (`party.mandate/1`, `party.dispute/1`, ...) are not attester statements.
 * True when no slot names the account.
 */
export function attesterTypeAllowed(record: AttesterTermsRecord, registry: AttesterRegistry, account: string, type: string): boolean {
  const types = effectiveAttesterTypes(record, registry, account)
  if (types == null || types.includes(type)) return true
  const isParty = Object.values(record.parties ?? {}).includes(account)
  if (!isParty) return false
  return Object.values(registry.slots).every((slot) => !slot.statementTypes.includes(type))
}

/**
 * True when every slot that names this account and allows this type has `mayBeParty`,
 * and {@link mayBePartyAccount} accepts the account. A delivery slot never does.
 */
export function attesterSlotAllowsParty(record: AttesterTermsRecord, template: AttesterTemplateView, registry: AttesterRegistry, account: string, type: string): boolean {
  if (!mayBePartyAccount(record, template, account)) return false
  let allowed = false
  for (const [name, terms] of Object.entries(record.attesters ?? {})) {
    if (!stringList(terms?.accounts)?.includes(account)) continue
    const entry = registry.slots[name]
    const list = terms?.types !== undefined ? stringList(terms.types) ?? [] : entry?.statementTypes ?? []
    if (!list.includes(type)) continue
    if (!entry?.mayBeParty || entry.class === 'delivery') return false
    allowed = true
  }
  return allowed
}

/**
 * Ingest rule for one statement. A missing `types` list is the registry entry's `statementTypes`.
 * A delivery-proof type is allowed only from the delivery slot. Deny-listed accounts are `NOT_A_PARTY`.
 * An account named by no slot, posting some other type, is left to the caller's party check.
 */
export function checkAttesterStatement(
  record: AttesterTermsRecord,
  template: AttesterTemplateView,
  registry: AttesterRegistry,
  account: string,
  type: string,
  deny: readonly string[] = [],
): AttesterStatementResult {
  if (deny.includes(account)) return { ok: false, code: 'NOT_A_PARTY', reason: account }
  const proof = template.deliveryProof
  if (proof && type === proof.statementType) {
    const slot = typeof proof.attester === 'string' ? proof.attester : ''
    const accounts = stringList(record.attesters?.[slot]?.accounts) ?? []
    if (!accounts.includes(account)) return { ok: false, code: 'TYPE_NOT_ALLOWED', reason: `${type} is not in this attester's types` }
  }
  if (!attesterTypeAllowed(record, registry, account, type)) return { ok: false, code: 'TYPE_NOT_ALLOWED', reason: `${type} is not in this attester's types` }
  return { ok: true }
}
