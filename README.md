<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/backed-logo-dark.svg">
    <img src="brand/backed-logo.png" alt="Backed" width="320">
  </picture>
</h1>

Pay an exact USDC invoice with XLM on Stellar testnet. It is for merchants and invoicing tools that price in USDC and have customers holding XLM, including customers on smart wallets.

A merchant shares a pay link. The payer spends XLM, the [AXIS](https://axis.markets) order book converts it, and the merchant receives exactly the invoiced USDC in one transaction. Each `(merchant, invoice_id)` can be paid once. It works for classic accounts and for smart wallets (contract accounts), which cannot send classic path payments.

**Live app:** https://backed-hazel.vercel.app

To try it without a wallet, open a [pay link for 0.1 USDC](https://backed-hazel.vercel.app/pay?to=GCC63ZWZMASE4DLUSJ3USV6NAAHUIBOMDL45I3JLSWQXI23SJGUA5UIV&amount=0.1&invoice=TRY-1) and click **Check the orders**, or read a [paid invoice](https://backed-hazel.vercel.app/receipt?merchant=GCC63ZWZMASE4DLUSJ3USV6NAAHUIBOMDL45I3JLSWQXI23SJGUA5UIV&invoice=DEMO-3ABC5341&amount=0.1) from the contract.

## Proof on testnet

Recorded by `npm run demo` (a staged test, see [Limits](#limits)):

| What happened | Evidence |
| --- | --- |
| A smart wallet paid a 0.1 USDC invoice. AXIS skipped a dead order, the merchant got exactly 0.1 USDC, the wallet spent 0.9 of the 1 XLM it signed for | [`dd740d0b…`](https://stellar.expert/explorer/testnet/tx/dd740d0baa3e6d19513b31e39a28ef0d7c1db68618becf720368d3471f00f41d) |
| The wallet's standing 5 XLM allowance to AXIS kept its amount and expiry (ledger 6590019) | same run |
| Paying the same invoice again is refused with `InvoiceAlreadyPaid` (104) | simulated by the demo |
| Backed deployed | [`11df04ae…`](https://stellar.expert/explorer/testnet/tx/11df04aeb698b0433048702ebcf5671a433a85ae95418fb27aa969e09f36ea24) |

Backed: [`CCSYQL35DHGR54AKGV5TEDB3FDL76GG6YBFNAGLU2TJ2LJDINSZNJDZD`](https://stellar.expert/explorer/testnet/contract/CCSYQL35DHGR54AKGV5TEDB3FDL76GG6YBFNAGLU2TJ2LJDINSZNJDZD)
AXIS testnet: `CCS2SLLUZL6NTDK6FJWACLR3ZBO6I6F4C5SUYKF47GHMV576NZS5AXIS`

## How to run

You need Node 22.12 or later. `npm test` also needs a Rust toolchain. Building or deploying the contract needs the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) and `rustup target add wasm32v1-none`.

```bash
npm install
npm test          # contract tests against the real AXIS WASM, then server tests
npm run demo      # testnet, no wallet and no keys needed
npm start         # http://127.0.0.1:8787
```

`npm run demo` funds throwaway accounts with Friendbot, deploys a small smart wallet, buys USDC for two test makers on the classic testnet DEX, posts their AXIS orders, pays an invoice, checks the results on chain, then cancels the orders. It writes its testnet keys to `.env` (ignored by git).

Env vars (see `.env.example`): `DEMO_*_SECRET` are created by the demo; `PORT` changes the local port; `DEPLOYER_SECRET` is used by `npm run deploy`; `RPC_URL` optionally points the server at a private testnet RPC. `npm run build` builds the Next.js app that runs on Vercel.

## How it works

1. **Request** (`/pay?request`): enter your address and amount, copy the pay link. Your account needs a USDC trustline.
2. **Pay** (open the link): the app quotes on AXIS and lists the orders, then simulates the payment to show which fill and which AXIS skips. You sign that exact order list with Freighter.
3. **Receipt** (`/receipt?merchant=…&invoice=…`): reads the record from the contract, and flags a payment smaller than the amount in the link.

## Contract

`pay_invoice(payer, merchant, invoice_id, usdc_amount, max_xlm, order_ids) -> Receipt`

1. The payer authorizes the call and one transfer of `max_xlm` XLM into Backed.
2. Backed lets AXIS take up to `max_xlm` of its own XLM until the end of that ledger, then buys exactly `usdc_amount` with `FillOrKill`. AXIS skips orders whose maker cannot settle.
3. Backed sends the USDC to the merchant, refunds the unused XLM, stores the receipt and emits `invoice_paid`.

The payer's token allowances are never read or written. The contract has no admin and cannot be upgraded.

| Error | Meaning |
| --- | --- |
| 101 | Amounts must be above zero |
| 102 | Invoice id must be 1 to 64 bytes |
| 103 | The merchant cannot be Backed itself |
| 104 | Invoice already paid |
| 105 | The merchant cannot receive USDC (no trustline or deauthorized) |
| 106 | AXIS returned less than the invoice |
| 709 | From AXIS: cannot fill within `max_xlm` |

`invoice(merchant, invoice_id)` returns the receipt. Receipts are persistent entries: if their TTL runs out they are archived, not deleted, so a paid invoice stays paid.

## Why a contract

AXIS already skips makers that cannot settle, and Backed relies on that instead of re-checking orders. AXIS sends what it buys to the caller. Backed adds: paying a third party the exact amount in the same transaction, a paid-once receipt, and a bounded signature (one XLM transfer) that leaves the payer's allowances alone. A classic account can also pay an exact USDC amount with a path payment, often with more liquidity; contract accounts cannot use classic operations.

## Tests

`contracts/backed/src/test.rs` runs the AXIS WASM deployed on testnet and mainnet (vendored under `contracts/backed/vendor/`, MIT). The tests cover the exact payout and refund, skipping a dead maker, double payment, an untouched allowance and its expiry, an unfillable or overpriced order, a merchant without a trustline, bad input, and the exact authorization the payer signs.

## Limits

- Testnet only.
- What is mocked in tests: a tiny oracle that satisfies AXIS's constructor, and maker orders written straight into AXIS storage (listing a market needs a live oracle).
- The demo is staged: it posts both orders above the market price so bots leave them alone, and zeroes one maker's allowance.
- The demo's smart wallet is a minimal ed25519 account contract (`contracts/demo-wallet`), not a passkey wallet. The web app signs with Freighter only.
- Anyone can pay any amount under an invoice id. Use unguessable ids (the link builder does) and check the amount on the receipt.
- AXIS liquidity is small and moves. If listed orders are taken between signing and inclusion, the payment fails and nothing moves.

## License

MIT. The vendored AXIS WASM is © StellarExpert, MIT (`contracts/backed/vendor/LICENSE-AXIS`).
