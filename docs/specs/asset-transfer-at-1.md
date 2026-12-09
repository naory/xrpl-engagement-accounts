# asset-transfer@1: a registered asset, no holdback

Status: shipped. Policy `pol_asset-transfer@1.0.0`. The template books zero Tickets and stores no pre-signed transactions. It is the marketplace-escrow live-signing shape for one registered asset. There is no holdback and there are no milestones. The shared timeout machinery is the one documented in [`marketplace-escrow-at-1.md`](marketplace-escrow-at-1.md).

The buyer is `principal`. The seller is `counterparty`. A named registry, who is not a party, posts `registry.transfer/1`.

## Weights

Same as `marketplace-escrow@1`: principal 3, counterparty 3, arbiter 4, co-signer 2, quorum 7 (`weight` (`templates/asset-transfer@1.json:7`), `quorum` (`templates/asset-transfer@1.json:12`)). `signing` is `"live"` (`signing` (`templates/asset-transfer@1.json:110`)).

The arbiter plus either party can move the funds. Arbiter plus co-signer is 6 and cannot.

## Outcomes

| Outcome | Who signs | What it pays |
|---|---|---|
| `release.confirm` | buyer, seller, co-signer | Seller gets the price less the 0.5% fee. Nothing is held back. Anything extra goes back to the buyer. |
| `refund.agreed` | buyer, seller, co-signer | The whole balance back to the buyer. |
| `dispute.refund` | arbiter + buyer | The arbiter's ruling for the buyer. The co-signer does not sign. |
| `dispute.release` | arbiter + seller | The arbiter's ruling for the seller. Nothing is held back. |
| `default.refund` | arbiter + either party | No `registry.transfer/1` by `shipBy`. One sweep of the whole balance to the buyer. |
| `default.release` | arbiter + either party | A recorded transfer and no bonded dispute by `inspectBy`. Seller gets the price less the fee. |

Either party can be the first signer on a timeout. The arbiter signs second. The payout is still the one for the winner. `enforcement` on both timeouts is `"advisory"` (`enforcement` (`templates/asset-transfer@1.json:49`)).

## Timers

The names stay `shipBy` and `inspectBy`.

| Timer | Shipped default | Meaning |
|---|---|---|
| `shipBy` | 259200s from open | The registry's deadline to post `registry.transfer/1`. None: `default.refund`. |
| `inspectBy` | 864000s from open | The buyer's window to dispute a recorded transfer. Then `default.release`. |
| `rulingDueBy` | 432000s from the dispute | Ops alert only. Silence moves no money. |

## Delivery proof

`deliveryProof` names the `registry` slot, `registry.transfer/1`, and `ENG/ATTESTER/REGISTRY` (`deliveryProof` (`templates/asset-transfer@1.json:85`)). There is no pass/fail field. Any receipted statement of that type from the named registry is the transfer.

`registry.transfer/1` keeps `maxLagSecs` 21600 (`registry.transfer/1` (`packages/policy/src/pipeline.ts:23`)). A statement observed more than 6 hours before the co-signer receipts it is `STALE`, including inside the `shipBy` window. A statement the seller signs is `SELF_ATTESTED`, including when the seller's key is the registry account's RegularKey. A party's own RegularKey is not checked: any account can point it at any address, so a buyer pointing theirs at the registry or its clerk key does not get the registry's statement refused.

The seller posting `registry.transfer/1` is refused `SELF_ATTESTED`. Someone who was not named is `NOT_A_PARTY`. A second statement is `ALREADY_SHIPPED`.

## What this does not enforce

Missed deadlines are advice. The co-signer publishes a notice. The ledger does not close the account because a clock passed. The arbiter plus one party still has to sign. If the arbiter is down, funds wait.

The arbiter plus one party can move the funds. The co-signer is not on those signer sets.

## Demo

`npm run demo:asset-transfer` on Testnet. The script builds an in-memory copy and does not write it (`library` (`packages/cosigner/demo/asset-transfer-testnet.ts:145`)).

1. The named registry records the transfer and the buyer confirms: the seller gets the price minus the fee, nothing is held back, and the account is deleted.
2. No transfer by the deadline: the buyer gets the full balance back.
3. A transfer statement from the seller is refused.
