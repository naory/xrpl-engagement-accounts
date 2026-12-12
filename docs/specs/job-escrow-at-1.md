# job-escrow@1: one job or bounty

Status: shipped. Policy `pol_job-escrow@1.0.0`. The template books zero Tickets and stores no pre-signed transactions. It is the marketplace-escrow live-signing shape for a single deliverable: an SLA-backed agent job or a one-shot bounty. No milestones and no change orders. The shared timeout machinery (notice, on-demand proposal, arbiter checks, 30-ledger window) is the one documented in [`marketplace-escrow-at-1.md`](marketplace-escrow-at-1.md).

The client is `principal`. The provider is `counterparty`. A named verifier, who is not a party, posts `inspection.certificate/1`.

## Weights

Same as `marketplace-escrow@1` and `hotel@2`: principal 3, counterparty 3, arbiter 4, co-signer 2, quorum 7 (`weight` (`templates/job-escrow@1.json:10`), `quorum` (`templates/job-escrow@1.json:31`)). `signing` is `"live"` (`signing` (`templates/job-escrow@1.json:132`)).

Minimal winning sets: `{counterparty, arbiter}`, `{principal, arbiter}`, `{principal, counterparty, cosigner}`. The arbiter plus either party can move the funds. Arbiter plus co-signer is 6 and cannot. A normal confirm is client + provider + co-signer.

## Outcomes

| Outcome | Who signs | What it pays |
|---|---|---|
| `release.confirm` | client, provider, co-signer | Provider gets the price less the 0.5% fee. Anything extra goes back to the client. |
| `refund.agreed` | client, provider, co-signer | The whole balance back to the client. |
| `dispute.refund` | arbiter + client | The arbiter's ruling for the client. The co-signer does not sign. |
| `dispute.release` | arbiter + provider | The arbiter's ruling for the provider. The co-signer does not sign. |
| `default.refund` | arbiter + either party | No certificate by `shipBy`. One sweep of the whole balance to the client. |
| `default.release` | arbiter + either party | A pass, and no bonded dispute by `inspectBy`. Provider gets the price less the fee. |

Either party can be the first signer on a timeout. The arbiter verifies its own ledger and signs second. The payout is still the one for the winner, not for whoever signed first. `enforcement` on both timeouts is `"advisory"` (`enforcement` (`templates/job-escrow@1.json:68`)).

## Timers

The names stay `shipBy` and `inspectBy`, the same anchors as marketplace escrow.

| Timer | Shipped default | Meaning |
|---|---|---|
| `shipBy` | 259200s from open | The verifier's deadline to post the certificate. No certificate: `default.refund`. |
| `inspectBy` | 864000s from open | The client's window to dispute a pass. Then `default.release`, unless a dispute is open or the certificate failed. |
| `rulingDueBy` | 432000s from the case opening | Ops alert only (`onExpire: "escalate"`). A late ruling is still accepted. Silence moves no money. |

The floors are policy params: `minShipWindow` 86400s and `minInspectGap` 604800s (`minShipWindow` (`policies/job-escrow@1.0.0.json:22`), `minInspectGap` (`policies/job-escrow@1.0.0.json:23`)).

## Delivery proof

```json
"deliveryProof": {
  "attester": "verifier",
  "statementType": "inspection.certificate/1",
  "credentialType": "ENG/ATTESTER/INSPECTION",
  "passField": "result",
  "passValue": "pass",
  "onFail": "dispute"
}
```

(`deliveryProof` (`templates/job-escrow@1.json:104`).)

- The statement has to come from an account named in `record.attesters.verifier.accounts`. The provider, the client, and anyone unnamed are refused (`SELF_ATTESTED` or `NOT_A_PARTY`).
- One certificate. A second is `ALREADY_SHIPPED`.
- `claim.result == "pass"` is a pass. Anything else, including `"fail"`, is a fail (`passValue` (`templates/job-escrow@1.json:109`), `onFail` (`templates/job-escrow@1.json:110`)).
- A fail blocks `default.release` (`VERIFICATION_FAILED` (`policies/job-escrow@1.0.0.json:126`), and the arbiter's check 5, `VERIFICATION_FAILED` (`packages/cosigner/src/timeout-arbiter.ts:161`)).
- A fail also blocks `default.refund`. The case opens at the certificate's `issuedAt` (`verificationFailedAt` (`packages/cosigner/src/service.ts:1475`)). `proposeTimeout` returns `AWAITING_RULING`, not `NOT_DUE`. The arbiter can rule. The overdue page fires. The fail does not refund by itself. A party asking the arbiter for a timeout must show every receipted certificate. Leaving one out is refused at check 5 with `DELIVERY_PROOF_WITHHELD` (`DELIVERY_PROOF_WITHHELD` (`packages/cosigner/src/timeout-arbiter.ts:134`)). That holds when the arbiter reads the receipts from the co-signer, as `verifyTimeout` does (`verifyTimeout` (`packages/cosigner/src/service.ts:1398`)). A compromised co-signer withholding a receipt is the residual already documented for marketplace escrow.
- A pass with no bonded dispute releases after `inspectBy`.

## What this does not enforce

Missed deadlines are advice. The co-signer publishes a `cosigner.timeout/1` notice and, on request, a short-lived proposal. The ledger does not close the account because a clock passed. Someone still has to sign: the arbiter plus one party. If the arbiter is down, funds wait.

The arbiter plus one party can move the funds. That is the same V10 disclosure as marketplace escrow. The co-signer is not on those signer sets, so the policy is not on the ledger for a timeout or a ruling.

A verifier who colludes with the provider and posts `pass` gets the provider paid, on the client's confirm or at `inspectBy`. The client's only remedy is a dispute, bonded at the price plus `minDisputeBond`, posted before `inspectBy`. After that window a pass releases.

## Demo

`npm run demo:job-escrow` on Testnet. The script builds an in-memory copy (45s delivery, 110s client window, 20s ruling) and does not write it (`library` (`packages/cosigner/demo/job-escrow-testnet.ts:145`)).

1. Verifier passes and the client confirms: the provider gets the price minus the fee, and the account is deleted.
2. No certificate by the deadline: the client gets the full balance back.
3. Pass, client silent: the provider is paid after the window.
4. Verifier fails: no automatic release, and a ruling is receipted (`RULING_OVERDUE` pages). The ruling is a refund: the arbiter and the client sign `dispute.refund`, the client gets the full balance, and the account is deleted.
5. An early refund is `NOT_DUE`. A statement from a verifier who was not named is `NOT_A_PARTY`.
