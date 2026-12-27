# Backed

Backed is an exact-out checkout and a fault-isolating router for AXIS on Stellar testnet. A take fills the signed amount, or the contract refuses and names the order that could not pay. Tokens stay in the maker and taker accounts. The take never rests as a new order.

A shop can sell a fixed XLM amount, or pay an exact USDC invoice. A partial fill leaves the shop short, and a resting order leaves the payment open.

## How it works

```mermaid
flowchart TD
    Page["Page · Freighter on testnet"] -->|"POST /preview"| Preview
    Demo["npm run demo · staged mechanism test"] -->|"POST /preview"| Preview

    subgraph Backend["Node backend · no signing key"]
        Preview["preview"] --> Quote["AXIS quote · sell or exact USDC"]
        Quote --> Read["Read order, maker USDC balance, allowance to AXIS"]
        Read --> Backed{"Listed makers can pay this fill?"}
        Backed -->|"poisoned order, remainder can fill"| Evict["Drop that order and check again"]
        Backed -->|"no"| Named["Preview refused · name the order id"]
        Evict --> Backed
        Backed -->|"yes"| Prepare["POST /prepare · simulate take or pay_exact_out"]
        Prepare --> Unsigned["Unsigned XDR"]
    end

    Unsigned --> Sign{"Who signs?"}
    Sign -->|"page"| Freighter["Freighter"]
    Sign -->|"demo"| Local["Demo keypair"]
    Freighter --> Submit["Submit to Soroban testnet"]
    Local --> Submit

    subgraph Take["Backed contract"]
        Submit --> Auth["trader.require_auth"]
        Auth --> Walk["Walk listed order ids · at most 20"]
        Walk --> Funds{"Balance and allowance cover this claim?"}
        Funds -->|"no"| Refuse["Publish refuse · name hop and order · no transfer"]
        Funds -->|"yes"| Trade["AXIS FillOrKill · sell or exact out"]
        Trade --> Limit{"Fill meets the signed limit?"}
        Limit -->|"no"| Revert["Revert"]
        Limit -->|"yes"| Fill["Return sold and bought"]
    end

    Fill --> Result["POST /result · Filled"]
    Refuse --> ResultRefuse["POST /result · Refused · order id"]
```

**Preview (`POST /preview`).** Sell mode quotes a direct USDC/XLM path for a fixed XLM amount. Invoice mode quotes a direct path for an exact USDC amount. The backend re-reads each listed order, the maker USDC balance, and the allowance to AXIS. One allowance backs every order that maker has selling USDC. If a listed order is missing, on the wrong pair, expired, duplicated, or unbacked, and the remaining orders can still meet the signed limit, preview drops that order. If the remainder cannot fill, preview names the order and the wallet stays closed.

**Prepare (`POST /prepare`).** Sell mode simulates `take`. Invoice mode simulates `pay_exact_out`. The page asks Freighter to sign. The demo signs with the local key. Neither path gives the server a signing key.

**Contract.** `take` requires the first order to buy native XLM, then sells that XLM through `take_exact_in`. `pay_exact_out` buys an exact USDC amount and spends no more than the signed maximum XLM. The walker re-reads each listed order. A missing order, the wrong pair, a worse price, an expired order, a duplicate, or a maker who cannot pay is refused before any transfer. The refusal publishes a `refuse` event with the hop, the order index, the order id, and the error code, then traps. A release WASM is built with `debug-assertions = false`, so a `log!` line is not available to name the order.

`swap_path` passes AXIS `swap` the selling amount and then the buying amount. On Buy, those are the maximum in and the exact out. A multi-hop Buy walk starts at the last hop. `inspect_path` returns the first refused hop and order without trapping, and it rejects a repeated order id.

**Result (`POST /result`).** After the transaction lands, the page reads the sold and bought amounts, or the order id from the `refuse` event.

## What AXIS already does

AXIS keeps tokens in the maker account. An open order can stay listed after the maker spends the tokens or the allowance expires. A plain `Fill` can skip that maker and succeed short. `FillOrKill` reverts with `709 NotFilled` and does not name the order. One trade fills at most 20 makers. The caller lists the order ids. AXIS does not search the book for the caller.

The AXIS quote already prefers backed liquidity. That quote is a hint.

## What Backed adds

The contract re-reads each listed order, the maker balance, and the maker allowance to AXIS. Earlier orders in the list consume that allowance first. If the remainder cannot pay, the contract refuses before any transfer and names that order.

The same signature can open a missing trustline for a classic account, grant the allowance AXIS needs, and call AXIS as `FillOrKill`. If the fill misses the signed limit, the take reverts. The contract holds no tokens.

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

`npm run measure-book` lists the active AXIS testnet USDC/XLM orders, then re-reads each maker’s USDC balance and allowance to AXIS. The measurement on 27 December 2026 at 09:18:44 UTC:

| Count | Value |
| --- | --- |
| Listed orders | 11 |
| Makers | 6 |
| Orders that list more USDC than that maker can pay | 8 |
| Makers whose listed USDC exceeds what they can pay | 4 |
| Advertised USDC | 9.579615 |
| USDC those makers can pay | 0.2530499 |
| Quote for 1.29 XLM | 0.2035029 |
| Contract tests | 23 |

One listed order, `192232582923772328096133592905809619232`, asks for 2 USDC. That id is an AXIS order id. The transaction that posted it is [`dec5511015a47cab7f260b5f674a17c3684c3226872a53f840c2b8a5551756ed`](https://stellar.expert/explorer/testnet/tx/dec5511015a47cab7f260b5f674a17c3684c3226872a53f840c2b8a5551756ed). At that read the demo maker `GD2LZ7JUT7L3KOKN5S5PB6AMQH3FDDUJ6GCSOVM2IU6UTCRR55Y44U4S` held 1.4259928 USDC, and the allowance to AXIS was 0. The book changes. The proof page remeasures when it opens. The 23 tests are in `contracts/backed/src/tests/`.

## Live ids

| Item | Id |
| --- | --- |
| Backed | `CBKA54MPW5BQRS4MUB4OZMRVB5423PERDQCFZHUAELTXJWOMPMXKSS5W` |
| AXIS testnet | `CCS2SLLUZL6NTDK6FJWACLR3ZBO6I6F4C5SUYKF47GHMV576NZS5AXIS` |
| USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| USDC issuer | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |

The wallet guide and the contract-client page still hardcode `CAVICL644SJP472RBLELX2BLIXBXWPRKQL4N3E7S3YZR4BB3ERJC4XTY`. This app does not use that id. The backend reads `https://demo-api.axis.markets/contract` and serves the pinned AXIS id.

## Proof

`npm run demo` is a staged mechanism test. On this contract it produced:

- Two-maker refusal, index 1: [`a7c9fdf041df41b26f2bbb62a8236072b9f414e075d5faf306aaaf9266afc095`](https://stellar.expert/explorer/testnet/tx/a7c9fdf041df41b26f2bbb62a8236072b9f414e075d5faf306aaaf9266afc095)
- Smaller fill against maker 1: [`2a46f00be4ea30251ec26d6060ae893fd0eff9a4df6f39cfaf6c37636b3c9a37`](https://stellar.expert/explorer/testnet/tx/2a46f00be4ea30251ec26d6060ae893fd0eff9a4df6f39cfaf6c37636b3c9a37)
- Exact-USDC `pay_exact_out`: [`d3703e28fd06855a1a8ba07b5eee5b41903cffa15ee077edbd2f98bfe0129b37`](https://stellar.expert/explorer/testnet/tx/d3703e28fd06855a1a8ba07b5eee5b41903cffa15ee077edbd2f98bfe0129b37)

The refusal was prepared while both staged makers were backed. Maker 2’s USDC allowance to AXIS was then set to 0, and the signed take failed on chain. `/result` named order `20041536739837946540645210517035837282` at index 1 with error `8`. The trade balances matched the balances from immediately before that take. The taker paid only the network fee.

After that refusal, preview of the same two-order route dropped maker 2. Maker 1 alone could not cover that route. A smaller take then filled against maker 1. `pay_exact_out` bought exactly 1 USDC.

A plain AXIS `FillOrKill`, after a maker allowance was set to 0, failed with `709 NotFilled` and did not name the order:

- FillOrKill: [`378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9`](https://stellar.expert/explorer/testnet/tx/378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9)

## Run

Node 22.12 or later. From the repo root:

```bash
npm install
npm start
```

The live site is `https://backed-hazel.vercel.app`. Locally, run `npm start` and open `http://127.0.0.1:8787`. `/take` sets a fixed XLM sell or an exact USDC invoice. `/makers` shows the orders the take would fill, any order dropped because it could not pay, or the order id that stops the take. Connect Freighter on testnet, then sign. `/receipt` shows the fill or the refusal. `/how` and `/proof` explain the check and the recorded hashes. The pages have no signing key.

`npm run demo` needs no wallet. It starts the backend if none is running, funds two makers, prepares a two-order take while both are backed, clears maker 2’s allowance, and requires `/result` to name that order at index 1. It then evicts maker 2 and fills a smaller take against maker 1, and runs one exact-USDC `pay_exact_out`. On the first run it writes `MAKER_SECRET`, `MAKER2_SECRET`, and `TAKER_SECRET` into `.env`. Git ignores `.env`.

Vercel serves the same pages and the same `/health`, `/preview`, `/prepare`, `/result`, and `/book` paths. The build command is `npm run build`.

```bash
cargo test
npm test
```

Remeasure the live books:

```bash
npm run measure-book
npm run measure-mainnet
```

## Testnet limits

This build is testnet only. Testnet USDC for the demo comes from selling XLM on AXIS. If the book cannot fill, the demo stops and points at the AXIS demo app.

AXIS may skip an unbacked maker in the quote. Backed still checks the orders it is given. If the book moves between preview and submit, the page shows the on-chain result.

A refused take still pays the network fee. USDC balances, and the maker XLM balances, stay where they were.

## Submission

Backed is an exact-out checkout and a fault-isolating router for AXIS. The take fills in full, or the contract refuses and names the order that could not pay.

- Contract: `CBKA54MPW5BQRS4MUB4OZMRVB5423PERDQCFZHUAELTXJWOMPMXKSS5W`
- Refusal: `a7c9fdf041df41b26f2bbb62a8236072b9f414e075d5faf306aaaf9266afc095`
- Fill: `2a46f00be4ea30251ec26d6060ae893fd0eff9a4df6f39cfaf6c37636b3c9a37`
- Exact USDC: `d3703e28fd06855a1a8ba07b5eee5b41903cffa15ee077edbd2f98bfe0129b37`
- Plain FillOrKill, 709 NotFilled: `378fb105111f8ccb15648a4947aa4c9ed32d6c355a33fa7d8d13dbef9bbc63f9`
- Live site: `https://backed-hazel.vercel.app`
- Judge path: `npm install` and `npm run demo`
- AXIS mainnet failures in the published window: 73 records, 38 with code 709, 31 with reason resources
- Contract tests: 23
- License: MIT
