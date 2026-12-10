// Platform authoring profile: field-pointing checks on top of V1–V18.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { REGISTRY } from '@eng/policy'
import { validateTemplate, type Template } from '../src/template.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const registry = Object.keys(REGISTRY)

function load(name: string): Template {
  return JSON.parse(fs.readFileSync(path.join(here, 'fixtures/authoring', name), 'utf8')) as Template
}
function messages(t: Template): string[] {
  return validateTemplate(t, { authoring: true, registry }).errors.map((e) => e.message)
}

describe('template authoring profile', () => {
  it('rejects a bad schema at the field', () => {
    expect(messages(load('bad-schema.json'))).toContain('roles.arbiter.weight: expected an integer, got "2"')
  })

  it('rejects signer weights other than 3/3/4/2 with quorum 7', () => {
    expect(messages(load('bad-weights.json'))).toContain('roles.arbiter.weight: expected 4, got 5')
  })

  it('rejects Tickets above zero', () => {
    expect(messages(load('tickets.json'))).toContain('tickets: expected 0, got 4')
  })

  it('rejects a statement type that is not in the registry', () => {
    const found = messages(load('unknown-statement.json'))
    expect(found).toContain('deliveryProof.statementType: "unknown.thing/1" is not in the registry')
    expect(found).toContain('attestationWindows.unknown.thing/1: "unknown.thing/1" is not in the registry')
  })

  it('rejects an escrow relabelled as an owner wallet', () => {
    const found = messages(load('owner-wallet-escrow.json'))
    expect(found).toContain('roles.principal.weight: expected the owner weight to meet quorum 7 alone, got 3')
    expect(found).toContain('roles.counterparty.kind: owner-wallet must not include a counterparty')
    expect(found).toContain('roles.arbiter.kind: owner-wallet must not include an arbiter')
    expect(found).toContain('roles.cosigner: winning set {counterparty, arbiter} does not include the owner and does not include the cosigner')
  })

  it('rejects an attester slot that is a party, using the V18 rule', () => {
    const t = load('unknown-statement.json')
    t.deliveryProof!.attester = 'counterparty'
    t.deliveryProof!.statementType = 'registry.transfer/1'
    t.attestationWindows = { 'registry.transfer/1': 'shipBy' }
    expect(messages(t)).toContain('deliveryProof.attester: "counterparty" is not an attester slot')
  })

  it('rejects an unknown attester slot and nothing else', () => {
    const found = messages(load('unknown-attester.json'))
    expect(found.length).toBeGreaterThan(0)
    expect(found.every((message) => message.includes('deliveryProof.attester'))).toBe(true)
    expect(found).toContain('deliveryProof.attester: "notaslot" is not an attester slot')
  })

  it('passes the five shipped templates, and owner-wallet is the weight override', () => {
    const files = ['marketplace-escrow@1.json', 'procurement@1.json', 'job-escrow@1.json', 'asset-transfer@1.json', 'shopping@1.json']
    for (const file of files) {
      const t = JSON.parse(fs.readFileSync(path.join(root, 'templates', file), 'utf8')) as Template
      const r = validateTemplate(t, { authoring: true, registry })
      expect(r.errors, file).toEqual([])
      expect(r.ok, file).toBe(true)
    }
    const shopping = JSON.parse(fs.readFileSync(path.join(root, 'templates/shopping@1.json'), 'utf8')) as Template
    expect(shopping.class).toBe('owner-wallet')
    expect(shopping.quorum).toBe(2)
  })
})
