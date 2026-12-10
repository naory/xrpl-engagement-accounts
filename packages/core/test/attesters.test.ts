// The shipped attester registry loads, and a bad file is refused before any deal sees it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { REGISTRY } from '@eng/policy'
import { documentHash } from '../src/statement.ts'
import { attesterRegistryDrift, loadAttesterDenyList, loadAttesterRegistry } from '../src/attesters.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const opts = {
  statementTypes: Object.keys(REGISTRY),
  selfAttest: Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest])),
}

function dirWith(files: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attesters-'))
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(body))
  return dir
}

const shipping = {
  slot: 'shipping', class: 'delivery', kind: 'SHIPPING', statementTypes: ['shipping.shipped/1'],
  credential: 'expiry-if-present', mayBeParty: false, status: 'active',
}
const vendor = {
  slot: 'vendor', class: 'gate', statementTypes: ['party.invoice/1'],
  credential: 'none', mayBeParty: true, status: 'active',
}

describe('attester registry files', () => {
  it('loads the six shipped slots and an empty deny-list', () => {
    const registry = loadAttesterRegistry(path.join(root, 'attesters'), opts)
    expect(Object.keys(registry.slots).sort()).toEqual(['approver', 'classifier', 'registry', 'shipping', 'vendor', 'verifier'])
    expect(registry.slots.shipping.statementTypes).toEqual(['shipping.shipped/1', 'shipping.delivered/1'])
    expect(registry.slots.vendor.credential).toBe('none')
    expect(registry.slots.vendor.mayBeParty).toBe(true)
    expect(registry.slots.approver.mayBeParty).toBe(true)
    expect(registry.slots.classifier.mayBeParty).toBe(false)
    expect(registry.slots.approver.kind).toBe('APPROVER')
    expect(loadAttesterDenyList(path.join(root, 'attesters'))).toEqual([])
    expect(registry.slots.courier).toBeUndefined()
  })

  it('rejects an alias, a delivery slot that may be a party, a role name, and a duplicate', () => {
    expect(() => loadAttesterRegistry(dirWith({ 'shipping.json': { ...shipping, alias: 'courier' } }), opts)).toThrow(/unknown field "alias"/)
    expect(() => loadAttesterRegistry(dirWith({ 'shipping.json': { ...shipping, mayBeParty: true } }), opts)).toThrow(/mayBeParty/)
    expect(() => loadAttesterRegistry(dirWith({ 'owner.json': { ...shipping, slot: 'owner' } }), opts)).toThrow(/template role/)
    expect(() => loadAttesterRegistry(dirWith({
      'a.json': shipping,
      'b.json': { ...shipping, slot: 'shipping' },
    }), opts)).toThrow(/already registered/)
  })
})

describe('attester registry drift', () => {
  it('names a changed slot, a missing slot, and stays empty when the pin still matches', () => {
    const registry = loadAttesterRegistry(dirWith({ 'shipping.json': shipping, 'vendor.json': vendor }), opts)
    const pinned = { shipping: documentHash(registry.slots.shipping) }
    expect(attesterRegistryDrift(pinned, registry)).toEqual([])
    expect(attesterRegistryDrift(undefined, registry)).toEqual([])
    const edited = loadAttesterRegistry(dirWith({
      'shipping.json': { ...shipping, status: 'deprecated' },
      'vendor.json': vendor,
    }), opts)
    const current = documentHash(edited.slots.shipping)
    expect(current).not.toBe(pinned.shipping)
    expect(attesterRegistryDrift(pinned, edited)).toEqual([{ slot: 'shipping', pinned: pinned.shipping, current }])
    const gone = loadAttesterRegistry(dirWith({ 'vendor.json': vendor }), opts)
    expect(attesterRegistryDrift(pinned, gone)).toEqual([{ slot: 'shipping', pinned: pinned.shipping, current: 'missing' }])
  })
})
