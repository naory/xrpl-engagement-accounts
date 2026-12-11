// Offline. Wallets are generated in the test. No seeds, no network.
//
// rippled Transactor::checkMultiSign
// src/libxrpl/tx/Transactor.cpp
// https://github.com/XRPLF/rippled/blob/09606be2bef50bd6f506f129105c475af4e70cdb/src/libxrpl/tx/Transactor.cpp#L1149-L1306
//
// A public key that derives to the signer account is the master key. That
// branch does not read sfRegularKey: an account missing from the ledger is
// accepted, and lsfDisableMaster returns tefMASTER_DISABLED even when
// RegularKey equals the account. Any other key is accepted only when the
// account exists and the key derives to sfRegularKey.
//
// vectors/ is the policy and template conformance set, so these cases are not
// added there. Each test name is conformance:checkMultiSign/<case>. The same
// cases are in the adapter's exact-multisig vectors as multisig_<case>.
import { describe, expect, it } from 'vitest'
import xrpl from 'xrpl'
import { encode, encodeForMultisigning } from 'ripple-binary-codec'
import { sign } from 'ripple-keypairs'
import { decodeAccountID } from 'ripple-address-codec'
import {
  ExactVerificationError,
  verifyExactPayload,
  type FetchAccountState,
  type XrplAccountState,
} from 'x402-xrpl-settlement-adapter/exact'

const LEDGER = 100
const { Wallet } = xrpl

type Key = InstanceType<typeof Wallet>
type SignerSpec = Key | { as: string; key: Key }

function compareAccountIds(a: string, b: string): number {
  return Buffer.compare(Buffer.from(decodeAccountID(a)), Buffer.from(decodeAccountID(b)))
}

function multiSigned(tx: Record<string, unknown>, signers: SignerSpec[]): string {
  const unsigned = { ...tx, SigningPubKey: '' }
  const entries = signers.map((s) => ('as' in s ? { account: s.as, key: s.key } : { account: s.address, key: s }))
  entries.sort((a, b) => compareAccountIds(a.account, b.account))
  const Signers = entries.map(({ account, key }) => ({
    Signer: {
      Account: account,
      SigningPubKey: key.publicKey,
      TxnSignature: sign(encodeForMultisigning(unsigned as never, account), key.privateKey),
    },
  }))
  return encode({ ...unsigned, Signers } as never)
}

const payTo = Wallet.generate().address
const requirements = {
  scheme: 'exact' as const,
  network: 'xrpl:1' as const,
  amount: '1000000',
  asset: 'XRP' as const,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: false as const },
}

function funded(over: Partial<XrplAccountState> = {}): XrplAccountState {
  return { exists: true, masterDisabled: false, regularKey: null, sequence: 5, ...over }
}

describe('verifyExactPayload checkMultiSign', () => {
  const payer = Wallet.generate()
  const a1 = Wallet.generate()
  const a2 = Wallet.generate()
  const tx = {
    TransactionType: 'Payment',
    Account: payer.address,
    Destination: payTo,
    Amount: '1000000',
    Fee: '12',
    Sequence: 5,
    LastLedgerSequence: LEDGER + 10,
  }
  const payerState = funded({
    masterDisabled: true,
    sequence: 5,
    signerList: {
      quorum: 2,
      signers: [
        { account: a1.address, weight: 1 },
        { account: a2.address, weight: 1 },
      ],
    },
  })

  function run(blob: string, accounts: Record<string, XrplAccountState>) {
    const fetchAccountState: FetchAccountState = async (_network, account) => accounts[account] ?? null
    return verifyExactPayload({
      requirements,
      payload: { signedTxBlob: blob },
      fetchAccountState,
      validatedLedgerIndex: LEDGER,
    })
  }

  async function refused(blob: string, accounts: Record<string, XrplAccountState>) {
    await expect(run(blob, accounts)).rejects.toMatchObject({
      name: 'ExactVerificationError',
      code: 'multisig_signer_not_authorized',
    })
    await expect(run(blob, accounts)).rejects.toBeInstanceOf(ExactVerificationError)
  }

  it('conformance:checkMultiSign/unfunded-signer-master-key', async () => {
    const blob = multiSigned(tx, [a1, a2])
    const result = await run(blob, {
      [payer.address]: payerState,
      [a1.address]: funded(),
    })
    expect(result.ok).toBe(true)
    expect(result.multisig).toBe(true)
  })

  it('conformance:checkMultiSign/master-disabled-regular-key-self', async () => {
    const blob = multiSigned(tx, [a1, a2])
    await refused(blob, {
      [payer.address]: payerState,
      [a1.address]: funded(),
      [a2.address]: funded({ masterDisabled: true, regularKey: a2.address }),
    })
  })

  it('conformance:checkMultiSign/funded-master-key', async () => {
    const blob = multiSigned(tx, [a1, a2])
    const result = await run(blob, {
      [payer.address]: payerState,
      [a1.address]: funded(),
      [a2.address]: funded({ masterDisabled: false, regularKey: null }),
    })
    expect(result.ok).toBe(true)
  })

  it('conformance:checkMultiSign/regular-key', async () => {
    const regular = Wallet.generate()
    const blob = multiSigned(tx, [a1, { as: a2.address, key: regular }])
    const result = await run(blob, {
      [payer.address]: payerState,
      [a1.address]: funded(),
      [a2.address]: funded({ masterDisabled: true, regularKey: regular.address }),
    })
    expect(result.ok).toBe(true)
  })

  it('conformance:checkMultiSign/key-matches-neither', async () => {
    const regular = Wallet.generate()
    const other = Wallet.generate()
    const blob = multiSigned(tx, [a1, { as: a2.address, key: other }])
    await refused(blob, {
      [payer.address]: payerState,
      [a1.address]: funded(),
      [a2.address]: funded({ masterDisabled: false, regularKey: regular.address }),
    })
  })
})
