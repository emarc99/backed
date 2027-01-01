<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/backed-logo-dark.svg">
    <img src="brand/backed-logo.png" alt="Backed" width="320">
  </picture>
</h1>

A designer invoices in USDC. A client holds XLM in a Stellar contract wallet, which cannot use classic path payments. Backed fills the exact invoice on [AXIS](https://axis.markets), pays the designer and refunds unused XLM in one transaction. **Stellar testnet only.**

[Try the smart wallet](https://backed-hazel.vercel.app/demo) · [Request payment with Freighter](https://backed-hazel.vercel.app/pay?request)

## Run locally

Node 22.12+; Rust for contract tests. From the repo root in PowerShell:

```powershell
npm ci
$env:BACKED_V2_ID="CDGEV4LE46OU5IDP2HBAYWUZY4UZBRRVJJUYLVXCBETKG7MA5645KCZ5"
npm start
```

Open [localhost](http://127.0.0.1:8787/). The hosted app uses the same [v2 testnet instance](https://stellar.expert/explorer/testnet/tx/00e3abc5a5c4bf93dc80c9040bc02500561b56062b31de797ce5b0c4f0d72d2b). No signing secrets or extension required for the demo. `PORT` defaults to 8787. `RPC_URL` optionally overrides server reads on testnet; the browser uses public Stellar testnet RPC directly.

## Record a fresh checkout

1. Open [Backed](https://backed-hazel.vercel.app/) → **Try smart wallet** (`/demo`) → **Create wallet & invoice**. Wait for the `C…` payer, the issued 0.1 USDC and the 1 XLM cap. **View issuance** links to the merchant transaction.
2. Click **Try 0.09 USDC**, then **Cap at 0.1 XLM**. Each is a real RPC simulation, not a broadcast. Show the #108 and #709 refusals and that the invoice stays open.
3. **Refresh quote** → **Approve up to 1 XLM**. Wait for **Invoice paid**. Show the ledger, wallet spend and refund, then **Try paying again** for the #104 duplicate simulation.
4. **Open merchant receipt** → click the transaction hash to inspect Stellar Expert. **View transaction ↗** on the ticket goes there directly. **New demo** starts another invoice; don't reload mid-run.

One browser run: [merchant issuance](https://stellar.expert/explorer/testnet/tx/089e013657689477426797f1f970e554f0952f4239da2f2f3818c8c2962d3baf) → [contract-wallet payment](https://stellar.expert/explorer/testnet/tx/9141fe8554e5e2a0724a5792cd5b16902432aae9691959ccd94ff78a8c6785e6) → [merchant receipt](https://backed-hazel.vercel.app/receipt?merchant=GDG3XHKMIA3OKO2HVEVYXFO2P32R3E3G32OCY7F3G4VVAIKOMDEGF5JE&invoice=WEB-FC537E766B5C2FD4). Ledger 6557108: 0.1 USDC delivered, 0.9 of 1 XLM spent, 0.1 XLM returned. The UI reads live state, not this example.

### What is staged

- The browser creates a fresh Ed25519 owner, fee account, merchant and maker in memory. Friendbot funds the setup; the maker buys 0.1 test USDC on the classic DEX and posts one real AXIS limit order at 9 XLM/USDC for 15 minutes. This is a controlled example, **not** a market quote. No external recipient, arbitrary amount or server signer is accepted.
- Only the `C…` wallet pays. The tab checks the exact `pay_invoice` invocation and its one bounded XLM transfer, signs with the owner via Stellar SDK `authorizeEntry`, then simulates with the signature so `__check_auth` runs. A separate `G…` signs the fee envelope. This disposable wallet is not a passkey, personal wallet import or recovery service. Reloading loses its keys. Never use real funds.
- Approval expires after two minutes or when the order expires, whichever comes first. Refresh re-simulates the order; use **New demo** if it was taken. Friendbot, DEX inventory, AXIS oracle availability and RPC can interrupt setup. If submission is uncertain, **Check confirmation** polls the same hash, never resends. Success requires ledger confirmation, contract receipt and matching balances.

## Merchant links and Freighter

On `/pay?request`, **Connect Freighter to issue** with a funded testnet account and USDC trustline. Enter the amount and ID → **Issue invoice** → sign → **Copy** or **Open link**. The app only shares a link after reading back the issued terms. Customers use **Check the orders** → **Connect Freighter to pay** if needed → **Sign and pay**. **Refresh orders** gets a fresh list under the same cap, requiring review again. This flow uses public AXIS liquidity, not the staged maker.

`issue_invoice(merchant, invoice_id, usdc_amount)` requires merchant authorization and fixes the amount once. `invoice_amount` reads it. `pay_invoice(payer, merchant, invoice_id, usdc_amount, max_xlm, order_ids)` requires payer authorization. Backed lends AXIS only its own bounded allowance for the current ledger and uses `FillOrKill`. The payer's allowances remain untouched. `invoice` reads the persistent receipt; refund is `max_xlm - xlm_spent`. Contract errors: 104 paid, 105 cannot receive, 107 unissued, 108 amount mismatch, 109 already issued. AXIS 709 means no exact fill within budget.

## Tests and deployment

```powershell
npm test                  # Soroban + offline Node tests
npm run demo              # live staged CLI test; uses BACKED_V2_ID, no saved keys
npm run build             # Next.js production build
npm run start:next        # http://localhost:3000
```

Rust tests use vendored AXIS WASM with a stub oracle and seeded orders. The CLI also stages an insolvent maker, verifies AXIS skipped it, checks the wallet's standing allowance and expiry, then cancels its own orders. [Example CLI payment](https://stellar.expert/explorer/testnet/tx/0b6035c3bb497135ae9c8cf8e20942f910a77eb64f2758739010ecbead6a3f54).

For a **new** testnet instance (e.g. after a reset), install the [Stellar CLI](https://developers.stellar.org/docs/tools/cli), run `rustup target add wasm32v1-none`, then `npm run deploy`. This builds via `stellar contract build`, funds a throwaway deployer, uploads missing WASM and prints `BACKED_V2_ID` and `DEMO_WALLET_WASM`. Export those values before starting. No deployment files or keys are written. For a hosted release, configure those public variables in the Next.js project and deploy this revision separately. Testnet resets/archival may require re-provisioning; RPC transaction links depend on event retention.

The [legacy contract](https://stellar.expert/explorer/testnet/contract/CCSYQL35DHGR54AKGV5TEDB3FDL76GG6YBFNAGLU2TJ2LJDINSZNJDZD) cannot be upgraded. `deployments.json` preserves the old ID for `/proof` and `/receipt?...&legacy=1` only. [Historical smart wallet payment](https://stellar.expert/explorer/testnet/tx/dd740d0baa3e6d19513b31e39a28ef0d7c1db68618becf720368d3471f00f41d) did not bind the billed amount. Old links do not migrate automatically: check prior receipts before issuing new IDs. The server refuses new payments when v2 is unset or points to v1.

## License

MIT. The vendored AXIS WASM is © StellarExpert, MIT (`contracts/backed/vendor/LICENSE-AXIS`).
