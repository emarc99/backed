# Backed

A take on AXIS testnet fills the signed XLM amount in full, or the contract refuses and names the order that could not pay. Tokens stay in the maker and taker accounts. The take never rests as a new order.

Backed is for a shop that must turn a fixed amount of XLM into USDC. A partial fill leaves the shop short, and a resting order leaves the XLM unsold.

## How it works

```mermaid
flowchart TD
    Page["Page · Freighter on testnet"] -->|"POST /preview"| Preview
    Demo["npm run demo · keys in .env"] -->|"POST /preview"| Preview

    subgraph Backend["Node backend · server/index.mjs · no signing key"]
        Preview["preview"] --> Quote["AXIS quote · direct USDC/XLM"]
        Quote --> Read["Read order, maker USDC balance, allowance to AXIS"]
        Read --> Backed{"Listed makers can pay this fill?"}
        Backed -->|"no"| Named["Preview refused · name the order id"]
        Backed -->|"yes"| Prepare["POST /prepare · simulate take"]
        Prepare --> Unsigned["Unsigned XDR"]
    end

    Unsigned --> Sign{"Who signs?"}
    Sign -->|"page"| Freighter["Freighter"]
    Sign -->|"demo"| Local["Demo keypair"]
    Freighter --> Submit["Submit to Soroban testnet"]
    Local --> Submit

    subgraph Take["Backed contract · take"]
        Submit --> Auth["trader.require_auth"]
        Auth --> Trust["USDC trust if the trader is a classic account"]
        Trust --> Walk["Walk listed order ids · at most 20"]
        Walk --> Funds{"Balance and allowance cover this claim?"}
        Funds -->|"no"| Refuse["Publish refuse · name the order · no transfer"]
        Funds -->|"yes"| Approve["Approve XLM to AXIS"]
        Approve --> Trade["AXIS trade · FillOrKill · Sell"]
        Trade --> Min{"Bought USDC meets min_usdc?"}
        Min -->|"no"| Revert["Revert"]
        Min -->|"yes"| Fill["Return sold and bought"]
    end

    Fill --> Result["POST /result · Filled"]
    Refuse --> ResultRefuse["POST /result · Refused · order id"]
```

**Preview (`POST /preview`).** The page and the demo both send the trader, the XLM amount, and the minimum USDC. The backend quotes AXIS for a direct USDC/XLM path, then re-reads each listed order, the maker USDC balance, and the allowance to AXIS. One allowance backs every order that maker has selling USDC. Earlier orders in the list consume that allowance first. If a maker cannot pay, preview names that order and the wallet stays closed.

**Prepare (`POST /prepare`).** The backend simulates `take` and returns the unsigned transaction. The page asks Freighter to sign. The demo signs with the local key. Neither path gives the server a signing key.

**Take.** The contract checks the same list again. A missing order, the wrong pair, a worse price, an expired order, or a maker who cannot pay is refused before any transfer. The refusal publishes a `refuse` event with the hop, the order index, the order id, and the error code, then traps. A release WASM is built with `debug-assertions = false`, so a `log!` line is not available to name the order. A take that can fill opens a missing USDC trustline for a classic account, approves the XLM AXIS will pull, and calls AXIS `trade` as `FillOrKill`. The bought USDC must meet the minimum. Tokens stay in the maker and taker accounts. The take never rests as a new order.

**Result (`POST /result`).** After the transaction lands, the page reads the sold and bought amounts, or the order id from the `refuse` event. If the book moved after preview, the page shows that on-chain result.

The same contract also exposes `take_exact_in`, `pay_exact_out`, `swap_path`, and `inspect_path`. `inspect_path` returns the first refused hop and order without trapping.

## What AXIS already does

AXIS keeps tokens in the maker account. An open order can stay listed after the maker spends the tokens or the allowance expires. A plain `Fill` can skip that maker and succeed short. `FillOrKill` reverts with `709 NotFilled` and does not name the order. One trade fills at most 20 makers. The caller lists the order ids. AXIS does not search the book for the caller.

The AXIS quote already prefers backed liquidity. That quote is a hint.

## What Backed adds

`take` re-reads each listed order, the maker USDC balance, and the maker allowance to AXIS. One allowance backs every order that maker has selling USDC. Earlier orders in the list consume that allowance first. If the remainder cannot pay, the contract refuses before any transfer and names that order. A missing order, the wrong pair, or a price worse than the limit from the signed XLM amount and the minimum USDC is refused the same way.

The same signature opens a missing USDC trustline, grants the XLM allowance AXIS needs, and calls AXIS `trade` as `FillOrKill`. If the bought USDC is below the minimum, the take reverts. A `FillOrKill` sell counts as filled when the leftover XLM cannot buy one base unit of USDC. That leftover stays with the trader. The contract holds no tokens.

The backend re-reads the same balances before the wallet opens. The contract check is the one that moves or refuses funds.

## AXIS mainnet audit

`npm run measure-mainnet` reads `https://api.axis.markets/failures?limit=500`, then re-reads one maker’s listed sells, balances, and allowances. The measurement on 26 December 2026 at 19:15:13 UTC, ledger 66204209:

| Count | Value |
| --- | --- |
| Failure records | 73 |
| Window | 2026-11-25 04:45:11 to 2026-12-25 23:09:42 |
| Code 709 | 38 |
| Reason resources | 31 |
| AXIS 703 InsufficientAllowance | 3 |
| AXIS 702 InsufficientBalance | 1 |

AXIS uses 709 for `NotFilled`. That code does not name an unbacked maker, and it does not prove the miss was an unbacked order. The sample swap [`ebc480d0172e4fffd954306ab16968c82821c0c7548fd37df9c35cdb932f2e67`](https://stellar.expert/explorer/public/tx/ebc480d0172e4fffd954306ab16968c82821c0c7548fd37df9c35cdb932f2e67) shows AXIS failing with contract error 709. The failure record names the outer contract that trapped.

Of the 31 resource records, 25 are `trade`, 5 are `update`, and 1 is `requote`. 26 ended as `invokeHostFunctionTrapped` and 5 as `invokeHostFunctionInsufficientRefundableFee`. The API reason `resources` does not by itself prove an under-declared footprint.

The four records that name the AXIS contract itself are three `703` updates and one `702` update. One `703` is [`35677133a36e5d0515996ec22d605af7923df40aef2f1854a293eabd41f5ead0`](https://stellar.expert/explorer/public/tx/35677133a36e5d0515996ec22d605af7923df40aef2f1854a293eabd41f5ead0), with 74 orders.

Maker `GDQJ6ZIOEFMEB7P3FXOZ4OWJ2HLACVBHLW2DCJGVXEW56JNXJY3BEOHU` listed 265.273045 USDC across 25 orders. That listed amount equals the USDC allowance to AXIS. The USDC balance was 279.2347844. The same maker listed 1581.9755459 XLM across 20 orders, equal to the XLM allowance. The XLM balance was 1679.1719595. The mainnet USDC/XLM book listed 10 orders from that one maker.

AXIS mainnet markets at that read were XLM/USDC, USDT0/USDC, USDC/EURC, XLM/SolvBTC, XLM/AQUA, PYUSD/USDC, XLM/XRF, XRF/USDC, and XLM/AFR. EURC, USDT0, and PYUSD trade against USDC. There is no direct XLM/EURC or XLM/PYUSD book.

## Testnet book

`npm run measure-book` lists the active AXIS testnet USDC/XLM orders, then re-reads each maker’s USDC balance and allowance to AXIS. The measurement on 26 December 2026 at 19:22:55 UTC:

| Count | Value |
| --- | --- |
| Listed orders | 6 |
| Makers | 4 |
| Orders that list more USDC than that maker can pay | 5 |
| Makers whose listed USDC exceeds what they can pay | 3 |
| Advertised USDC | 7.9221369 |
| USDC those makers can pay | 0.096453 |
| Quote for 1.29 XLM | no direct quote |
| Contract tests | 17 |

Three of those five short orders belong to the demo maker `GD2LZ7JUT7L3KOKN5S5PB6AMQH3FDDUJ6GCSOVM2IU6UTCRR55Y44U4S`. The other two belong to makers whose allowance to AXIS is 0. One listed order, `192232582923772328096133592905809619232`, asks for 2 USDC. That id is an AXIS order id. The transaction that posted it is [`dec5511015a47cab7f260b5f674a17c3684c3226872a53f840c2b8a5551756ed`](https://stellar.expert/explorer/testnet/tx/dec5511015a47cab7f260b5f674a17c3684c3226872a53f840c2b8a5551756ed). The demo maker holds 0.6035899 USDC, and the allowance to AXIS is 0. The book changes. The proof page remeasures when it opens. The 17 tests are in `contracts/backed/src/tests/mod.rs`.

## Live ids

| Item | Id |
| --- | --- |
| Backed | `CDHVLXA6SCY7ADT2CT6NAPC3X56ZVGN2ESP3WKIZ7I6DFJU3EP3PK3QK` |
| AXIS testnet | `CCS2SLLUZL6NTDK6FJWACLR3ZBO6I6F4C5SUYKF47GHMV576NZS5AXIS` |
| USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| USDC issuer | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |

The wallet guide and the contract-client page still hardcode `CAVICL644SJP472RBLELX2BLIXBXWPRKQL4N3E7S3YZR4BB3ERJC4XTY`. This app does not use that id. The backend reads `https://demo-api.axis.markets/contract` and serves the pinned AXIS id.

## Proof

`npm run demo` produced these testnet transactions on the current contract:

- Fill: [`48d50f0b57c26cef0d03fcd5d11419c242a09b5a613003c64c2c099094050109`](https://stellar.expert/explorer/testnet/tx/48d50f0b57c26cef0d03fcd5d11419c242a09b5a613003c64c2c099094050109)
- Refusal: [`ee030a1497b335c34a9a77406377400100c3e14614d5cfb17c2a71e7eff1a63c`](https://stellar.expert/explorer/testnet/tx/ee030a1497b335c34a9a77406377400100c3e14614d5cfb17c2a71e7eff1a63c)

The refusal failed on chain after the maker USDC allowance to AXIS was set to 0. The diagnostic events include a `refuse` event that names order `184025059815171958968500057005896939877` and error `8`. The trade balances matched the balances from immediately before that take. The taker paid only the network fee.

A plain AXIS `FillOrKill`, after the maker allowance was set to 0, failed with `709 NotFilled` and did not name the order:

- FillOrKill: [`378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9`](https://stellar.expert/explorer/testnet/tx/378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9)

`npm run fill-or-kill-miss` posts a maker order, prepares the `FillOrKill` while that maker can pay, clears the maker allowance, and submits the signed trade. The AXIS client stops a failed simulation before submit, so the recorded hash is the trade that landed and failed. The error event holds only `709`.

## Run

Node 22.12 or later. From the repo root:

```bash
npm install
npm start
```

The live site is `https://backed-hazel.vercel.app`. A visitor can open it and preview the makers without a wallet and without this machine. Signing still needs Freighter on testnet. Locally, run `npm start` and open `http://127.0.0.1:8787`. The landing page starts the take. `/take` sets the XLM amount and the minimum USDC. `/makers` shows the orders the take would fill, or the order id that cannot pay. Connect Freighter on testnet, then sign. `/receipt` shows the fill or the refusal. `/how` and `/proof` explain the check and the recorded hashes. The pages have no signing key. If Freighter is missing, the page says to install Freighter and switch it to testnet.

The page starts at 1.29 XLM for at least 0.2 USDC. Preview reads the live quote. The book changes. If preview names a worse price or an order that cannot pay, lower the minimum USDC or the sell amount until the listed makers can pay.

`npm run demo` needs no wallet. It starts the backend if none is running, funds a maker and a taker, fills, sets the maker allowance to 0, refuses the same take, then restores the allowance and fills again. The refused transaction is read back through `/result`, and the demo fails if that result does not name the same order. On the first run it writes `MAKER_SECRET` and `TAKER_SECRET` into `.env`. Those values are generated on the machine. Git ignores `.env`. `BACKED_URL` defaults to `http://127.0.0.1:8787`.

Vercel serves the same pages and the same `/health`, `/preview`, `/prepare`, `/result`, and `/book` paths from the Next.js app. The build command is `npm run build`. Local judges can keep using `npm start` and `npm run demo`. The pages still have no signing key.

Local contract tests, 17 of them:

```bash
cargo test
```

Remeasure the live books:

```bash
npm run measure-book
npm run measure-mainnet
```

## Testnet limits

This build is testnet only. Testnet USDC for the demo comes from selling XLM on AXIS. If the book cannot fill, the demo stops and points at the AXIS demo app.

AXIS may skip an unbacked maker in the quote. Backed still checks the orders the quote returns. If the book moves between preview and submit, the page shows the on-chain result. A timeout is unconfirmed. Check the transaction hash before submitting again.

A refused take still pays the network fee. USDC balances, and the maker XLM balance, stay where they were.

## Submission

Backed is for a shop that must turn a fixed XLM amount into at least a set USDC amount. A partial fill leaves the shop short, and a resting order leaves the XLM unsold. The take fills in full, or the contract refuses and names the order that could not pay.

- Contract: `CDHVLXA6SCY7ADT2CT6NAPC3X56ZVGN2ESP3WKIZ7I6DFJU3EP3PK3QK`
- Fill: `48d50f0b57c26cef0d03fcd5d11419c242a09b5a613003c64c2c099094050109`
- Refusal: `ee030a1497b335c34a9a77406377400100c3e14614d5cfb17c2a71e7eff1a63c`
- Plain FillOrKill, 709 NotFilled: `378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9`
- Live site: `https://backed-hazel.vercel.app`
- Judge path: `npm install` and `npm run demo`
- AXIS mainnet failures in the published window: 73 records, 38 with code 709, 31 with reason resources
- Contract tests: 17
- License: MIT
