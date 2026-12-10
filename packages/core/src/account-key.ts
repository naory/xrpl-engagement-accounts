/** Ledger view of one account, as far as key authorization needs it. */
export interface AccountKeyState {
  exists?: boolean
  masterDisabled?: boolean
  regularKey?: string | null
}

/**
 * The account's master key, unless that key is disabled, or the account's current RegularKey.
 * An account the ledger has not seen can still sign with its master key.
 * The co-signer pipeline and the arbiter's timeout check both use this.
 */
export function accountKeyAuthorized(account: string, signerAddress: string, state: AccountKeyState | undefined): boolean {
  if (!state || !state.exists) return signerAddress === account
  if (signerAddress === account) return !state.masterDisabled
  return state.regularKey === signerAddress
}
