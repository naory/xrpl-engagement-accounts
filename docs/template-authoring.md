# Template authoring

This page walks through one shipped template, `settlement-vault/asset-transfer@1`, and the check a platform runs on a template file. The check is `validateTemplate` in `packages/core/src/template.ts`. It does not change the co-signer, and it does not change a template's bytes.

`npm run validate-templates` still runs the V1–V18 checks on every file in `templates/`. `npm run validate-template <file>` runs those checks and the authoring profile below.

## Roles and weights

`templates/asset-transfer@1.json` is an escrow. The signer list is principal 3, counterparty 3, arbiter 4, co-signer 2, quorum 7.

```json
"roles": {
  "principal": { "weight": 3, "kind": "principal", "operatedBy": "external" },
  "counterparty": { "weight": 3, "kind": "counterparty", "operatedBy": "external" },
  "arbiter": { "weight": 4, "kind": "arbiter", "operatedBy": "external", "accreditation": "service" },
  "cosigner": { "weight": 2, "kind": "cosigner", "operatedBy": "service" }
},
"quorum": 7
```

The minimal winning sets are `{counterparty, arbiter}`, `{principal, arbiter}`, and `{principal, counterparty, cosigner}`. Arbiter plus one party meets quorum. Principal plus counterparty does not, until the co-signer signs.

Any other escrow shape is rejected. A role whose weight is not that number is reported on the field, for example `roles.arbiter.weight: expected 4, got 5`. The quorum must be 7.

`class: "owner-wallet"` is the declared override. It is not a bypass. The authoring check accepts that class only when all three of these hold:

- exactly one role has kind `owner` or `principal`, and that role's weight alone meets quorum
- no role has kind `counterparty` or `arbiter`
- every winning set that does not include that owner includes the `cosigner` role

In every class, the `cosigner` role must be `operatedBy: "service"` (or a `licensed:<type>` operator). A key the author holds and labels `cosigner` would meet the winning-set rule while taking the platform out of the spend path.

`shopping@1` and `procurement@1` already set `class: "owner-wallet"`. Both are owner 2, agent 1, co-signer 1, quorum 2. The owner's weight meets quorum alone, and the other winning set is agent plus co-signer. No extra field is required, and those files are not rewritten. An escrow signer list with the class changed to `owner-wallet` fails on the fields above.

## Deadlines and defaults

The template keeps the timer names `shipBy` and `inspectBy`. Both run from `open`.

- `shipBy` is 259200 seconds (3 days). If the registry has not posted `registry.transfer/1`, the co-signer emits a timeout notice for `default.refund`.
- `inspectBy` is 864000 seconds (10 days). After that, a recorded transfer with no bonded dispute emits a notice for `default.release`.
- `rulingDueBy` runs from `disputeOpened` and expires as `escalate`. That pages an operator. It does not move money.

`default.refund` and `default.release` are `enforcement: "advisory"` and `requires: "timeout"`. `signing` is `"live"`. Nothing is pre-signed.

Missed deadlines are advisory. The ledger does not enforce `shipBy` or `inspectBy`. The co-signer publishes a notice. The arbiter plus one party sign the close. The payout is still checked for the winner.

## deliveryProof and the attester slot

```json
"deliveryProof": {
  "attester": "registry",
  "statementType": "registry.transfer/1",
  "credentialType": "ENG/ATTESTER/REGISTRY"
}
```

`attester` is a slot name on the engagement record, not a signer role. Slots come from `attesters/*.json`. `validate-template`, `validate-templates`, the co-signer and the arbiter's delivery check all load that directory through `loadAttesterRegistry`. A delivery proof is accepted only when the entry is `class: "delivery"` and `status: "active"`. The shipped delivery slots are `shipping`, `verifier` and `registry`. `courier` is not one of them. The co-signer does not accept a slot just because the template declares it: `register` refuses a slot the registry does not list as active, and `ingest` refuses a statement type the slot does not list. When the record omits `types`, the slot's `statementTypes` apply. The seller is `counterparty`, so the seller cannot post this statement. `statementType` must be `type/version`, a key in the attestation registry (`REGISTRY` in `packages/policy/src/pipeline.ts`), and one of that slot's statement types. `registry.transfer/1` is in that registry and on the `registry` slot. `credentialType` must be the slot's credential type, here `ENG/ATTESTER/REGISTRY`.

`attestationWindows` maps `registry.transfer/1` to `shipBy`, so a transfer posted after the deadline is late.

A type that is not in the registry fails on the field: `deliveryProof.statementType: "unknown.thing/1" is not in the registry`. A slot that is not an active delivery entry fails on the field: `deliveryProof.attester: "notaslot" is not an attester slot`. A slot that is a party on the template fails the same way. `validate-templates` reports that failure as V18. `validate-template` reports it as A4.

## Policy params

`policyRef` is `pol_asset-transfer@1.0.0`. The params the deal actually uses include:

- `serviceFeeBps`: 50, so the seller receives the price less 0.5 percent
- `minDisputeBond`: `0.50`
- `minShipWindow`: `86400s`
- `minInspectGap`: `604800s`
- `arbiterCredentialType`: `ENG/ARBITER`
- `arbiterIssuers`: `$slot:arbiter.accreditor`

The template's own timers are longer than those floors. The dispute bond param is `minDisputeBond`, named by `dispute.bond.plusParam`.

There are no Tickets. A pre-signed outcome books Tickets, and the authoring check rejects that: `tickets: expected 0, got N`.

## Run the check

```bash
npm run validate-template templates/asset-transfer@1.json
```

```
> validate-template
> tsx --conditions=source packages/core/src/cli.ts validate-template --authoring templates/asset-transfer@1.json


✅ settlement-vault/asset-transfer@1  (templates/asset-transfer@1.json)
   minimal winning sets: {counterparty, arbiter}  {principal, arbiter}  {principal, counterparty, cosigner}
   tickets needed: 0, reserve: 1.4 XRP
   disclose V10: {counterparty, arbiter} can move funds without the principal
```

The process exits 0. A failure exits non-zero. Each authoring error names the field, for example `roles.arbiter.weight: expected 4, got 5`.

The same command accepts `marketplace-escrow@1`, `procurement@1`, `job-escrow@1`, `asset-transfer@1`, and `shopping@1`. `hotel@1` and `hotel@2` stay in `templates/` and fail `validate-template`. They are frozen legacy templates that predate these authoring rules. `hotel@1` is not 3/3/4/2 with quorum 7 and books 9 Tickets. `hotel@2` is 3/3/4/2 with quorum 7 and books 109 Tickets. `npm run validate-templates` still accepts them under V1–V18.

## Trust disclosures

The arbiter plus one party can move the funds. On this template that is buyer plus arbiter, or seller plus arbiter. The co-signer is not in that set. The V10 line in the output is that disclosure: `{counterparty, arbiter}` can move funds without the principal.

Missed deadlines are advisory only. The ledger checks the signer quorum. It does not check `shipBy`, `inspectBy`, or the meaning of `registry.transfer/1`.

The validator cannot catch collusion between an attester and a party. A registry that colludes with the seller and posts `registry.transfer/1` makes the release path available. The check can only see that the slot is not a signer role and that the statement type is in the registry. The platform picks the attesters. The buyer does not agree to that list.
