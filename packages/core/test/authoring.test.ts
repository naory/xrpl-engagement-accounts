// Platform authoring profile: field-pointing checks on top of V1–V18.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { REGISTRY } from '@eng/policy'
import { loadAttesterRegistry, type AttesterRegistry } from '../src/attesters.ts'
import { validateTemplate, type Template } from '../src/template.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const registry = Object.keys(REGISTRY)
const attesterRegistry: AttesterRegistry = loadAttesterRegistry(path.join(root, 'attesters'), {
  statementTypes: registry,
  selfAttest: Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest])),
})

function load(name: string): Template {
  return JSON.parse(fs.readFileSync(path.join(here, 'fixtures/authoring', name), 'utf8')) as Template
}
function messages(t: Template): string[] {
  return validateTemplate(t, { authoring: true, registry, attesterRegistry }).errors.map((e) => e.message)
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

  it('rejects a co-signer role the platform does not operate', () => {
    expect(messages(load('external-cosigner.json'))).toEqual(['roles.cosigner.operatedBy: expected "service" or "licensed:<type>" for the cosigner, got "external"'])
    const escrow = JSON.parse(fs.readFileSync(path.join(root, 'templates/asset-transfer@1.json'), 'utf8')) as Template
    escrow.roles.cosigner.operatedBy = 'external'
    expect(messages(escrow)).toContain('roles.cosigner.operatedBy: expected "service" or "licensed:<type>" for the cosigner, got "external"')
  })

  it('reports malformed blueprints and outcomes at the field instead of throwing', () => {
    const t = load('unknown-attester.json')
    const bp = Object.keys(t.blueprints)[0]
    const out = Object.keys(t.outcomes)[0]
    ;(t.blueprints as Record<string, unknown>)[bp] = { closes: false }
    ;(t.outcomes as Record<string, unknown>)[out] = { ...t.outcomes[out], signers: 'principal' }
    const found = messages(t)
    expect(found).toContain(`blueprints.${bp}.steps: expected an array of step names`)
    expect(found).toContain(`outcomes.${out}.signers: expected an array of role-name arrays`)
    expect(messages(null as unknown as Template)).toEqual(['(root): expected an object'])
  })

  it('rejects an attester slot that is a party, using the V18 rule', () => {
    const t = load('unknown-statement.json')
    t.deliveryProof!.attester = 'counterparty'
    t.deliveryProof!.statementType = 'registry.transfer/1'
    t.attestationWindows = { 'registry.transfer/1': 'shipBy' }
    expect(messages(t)).toContain('deliveryProof.attester: "counterparty" is not an attester slot')
  })

  it('rejects an unknown attester slot and nothing else', () => {
    const r = validateTemplate(load('unknown-attester.json'), { authoring: true, registry, attesterRegistry })
    expect(r.errors).toEqual([{ id: 'A4', message: 'deliveryProof.attester: "notaslot" is not an attester slot' }])
  })

  it('passes the five shipped templates, and owner-wallet is the weight override', () => {
    const files = ['marketplace-escrow@1.json', 'procurement@1.json', 'job-escrow@1.json', 'asset-transfer@1.json', 'shopping@1.json']
    for (const file of files) {
      const t = JSON.parse(fs.readFileSync(path.join(root, 'templates', file), 'utf8')) as Template
      const r = validateTemplate(t, { authoring: true, registry, attesterRegistry })
      expect(r.errors, file).toEqual([])
      expect(r.ok, file).toBe(true)
    }
    const shopping = JSON.parse(fs.readFileSync(path.join(root, 'templates/shopping@1.json'), 'utf8')) as Template
    expect(shopping.class).toBe('owner-wallet')
    expect(shopping.quorum).toBe(2)
  })
})
