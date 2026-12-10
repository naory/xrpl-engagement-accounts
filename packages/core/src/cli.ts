// Usage: tsx --conditions=source packages/core/src/cli.ts validate-template [--authoring] <file.json> [...]
import fs from 'node:fs'
import path from 'node:path'
import { REGISTRY } from '@eng/policy'
import { loadAttesterRegistry, type AttesterRegistry } from './attesters.ts'
import { validateTemplate, type Template } from './template.ts'

/** Params of the policy named by template.policyRef (`policyId@version`), if that file is in policies/. */
function policyParamsFor(templateFile: string, t: Template): Record<string, unknown> | undefined {
  if (t === null || typeof t !== 'object' || !t.policyRef) return undefined
  const dir = path.resolve(path.dirname(templateFile), '..', 'policies')
  if (!fs.existsSync(dir)) return undefined
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { policyId?: string; version?: string; params?: Record<string, unknown> }
    if (`${doc.policyId}@${doc.version}` === t.policyRef) return doc.params
  }
  return undefined
}

const args = process.argv.slice(2)
const cmd = args[0]
const authoring = args.includes('--authoring')
const files = args.slice(1).filter((a) => a !== '--authoring')
if (cmd !== 'validate-template' || files.length === 0) {
  console.error('usage: validate-template [--authoring] <template.json> [...]')
  process.exit(2)
}
const statementTypes = Object.keys(REGISTRY)
const selfAttest = Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest]))
let attesterRegistry: AttesterRegistry
try {
  attesterRegistry = loadAttesterRegistry(path.resolve(path.dirname(files[0]), '..', 'attesters'), { statementTypes, selfAttest })
} catch (e) {
  console.error((e as Error).message)
  process.exit(1)
}
let failed = 0
for (const f of files) {
  let t: Template
  try {
    t = JSON.parse(fs.readFileSync(f, 'utf8')) as Template
  } catch (e) {
    console.error(`\n❌ ${f}`)
    console.log(`   ERROR A1: (root): ${e instanceof SyntaxError ? 'not valid JSON' : (e as Error).message}`)
    failed++
    continue
  }
  // 25 XRP covers hotel@2 at its 14-night cap (109 Tickets: 23.2 XRP reserve + fee headroom); all of it returns at close.
  let r: ReturnType<typeof validateTemplate>
  try {
    r = validateTemplate(t, {
      preCreateFundingDrops: 25_000_000n,
      policyParams: policyParamsFor(f, t),
      registry: statementTypes,
      attesterRegistry,
      ...(authoring ? { authoring: true } : {}),
    })
  } catch (e) {
    // A shape the schema check does not cover yet: report it on this file and go on to the next.
    console.error(`\n❌ ${f}`)
    console.log(`   ERROR S0: malformed template: ${(e as Error).message}`)
    failed++
    continue
  }
  console.log(`\n${r.ok ? '✅' : '❌'} ${t?.templateId ?? f}  (${f})`)
  console.log(`   minimal winning sets: ${r.minimalWinningSets.map((s) => `{${s.join(', ')}}`).join('  ')}`)
  console.log(`   tickets needed: ${r.ticketsNeeded}, reserve: ${Number(r.reserveDrops) / 1e6} XRP`)
  for (const e of r.errors) console.log(`   ERROR ${e.id}: ${e.message}`)
  for (const w of r.warnings) console.log(`   warn  ${w.id}: ${w.message}`)
  for (const d of r.disclosures) console.log(`   disclose ${d.id}: ${d.message}`)
  if (!r.ok) failed++
}
process.exit(failed ? 1 : 0)
