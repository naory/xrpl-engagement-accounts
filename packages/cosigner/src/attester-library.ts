// The shipped attester registry, loaded once from `attesters/` next to `templates/`.
import { fileURLToPath } from 'node:url'
import { loadAttesterDenyList, loadAttesterRegistry, type AttesterRegistry } from '@eng/core'
import { REGISTRY } from '@eng/policy'

const dir = fileURLToPath(new URL('../../../attesters', import.meta.url))

let registry: AttesterRegistry | undefined
let deny: readonly string[] | undefined

export function shippedAttesterRegistry(): AttesterRegistry {
  if (!registry) {
    registry = loadAttesterRegistry(dir, {
      statementTypes: Object.keys(REGISTRY),
      selfAttest: Object.fromEntries(Object.entries(REGISTRY).map(([type, meta]) => [type, meta.selfAttest])),
    })
  }
  return registry
}

export function shippedAttesterDeny(): readonly string[] {
  if (!deny) deny = loadAttesterDenyList(dir)
  return deny
}
