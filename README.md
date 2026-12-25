# Backed

A take on AXIS testnet fills the signed XLM amount in full, or the contract refuses and names the order that could not pay. Tokens stay in the maker and taker accounts. The take never rests as a new order.

Backed is for a shop that must turn a fixed amount of XLM into USDC and cannot use a partial fill or a resting remainder.

## What AXIS already does

AXIS keeps tokens in the maker account. An open order can stay listed after the maker spends the tokens or the allowance expires. A plain `Fill` can skip that maker and succeed short. `FillOrKill` reverts with `709 NotFilled` and does not name the order. One trade fills at most 20 makers. The caller lists the order ids. AXIS does not search the book for the caller.

The AXIS quote already prefers backed liquidity. That quote is a hint.

## What Backed adds

`take` re-reads each listed order, the maker USDC balance, and the maker allowance to AXIS. One allowance backs every order that maker has selling USDC. Earlier orders in the list consume that allowance first. If the remainder cannot pay, the contract refuses before any transfer and names that order. A missing order, the wrong pair, or a price worse than the limit from the signed XLM amount and the minimum USDC is refused the same way.

The same signature opens a missing USDC trustline, grants the XLM allowance AXIS needs, and calls AXIS `trade` as `FillOrKill`. If the bought USDC is below the minimum, the take reverts. A `FillOrKill` sell counts as filled when the leftover XLM cannot buy one base unit of USDC. That leftover stays with the trader. The contract holds no tokens.

The backend re-reads the same balances before the wallet opens. The contract check is the one that moves or refuses funds.

## Live ids

| Item | Id |
| --- | --- |
| Backed | `CBW5I5C25HLOR6HV3YSWL3XAYMIQZAO2VAAQG6W6A5PC6C4PCQOGBGHB` |
| AXIS testnet | `CCS2SLLUZL6NTDK6FJWACLR3ZBO6I6F4C5SUYKF47GHMV576NZS5AXIS` |
| USDC SAC | `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| USDC issuer | `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` |

The wallet guide and the contract-client page still hardcode `CAVICL644SJP472RBLELX2BLIXBXWPRKQL4N3E7S3YZR4BB3ERJC4XTY`. This app does not use that id. The backend reads `https://demo-api.axis.markets/contract` and serves the pinned AXIS id.

## Proof

`npm run demo` produced these testnet transactions:

- Fill: [`08c8ff256a72a395308c404dd2f788b9ff713f0fc6ea97fb4c37ab6a71da5095`](https://stellar.expert/explorer/testnet/tx/08c8ff256a72a395308c404dd2f788b9ff713f0fc6ea97fb4c37ab6a71da5095)
- Refusal: [`67e1d42bb328ac767d7d27e9b682c51ee5c98988f528e39d4c520ff6cd2f880f`](https://stellar.expert/explorer/testnet/tx/67e1d42bb328ac767d7d27e9b682c51ee5c98988f528e39d4c520ff6cd2f880f)

The refusal failed on chain after the maker USDC allowance to AXIS was set to 0. The trade balances matched the balances from immediately before that take. The taker paid only the network fee.

## Run

Node 22.12 or later. From the repo root:

```bash
npm install
npm start
```

Open `http://127.0.0.1:8787`. Preview shows the orders the take would fill, or the order id that cannot pay. Connect Freighter on testnet, then sign. The page has no signing key. If Freighter is missing, the page says to install Freighter and switch it to testnet.

The amounts on the page are a starting point. The live book changes. If preview names a worse price or an order that cannot pay, lower the minimum USDC or the sell amount until the listed makers can pay.

`npm run demo` needs no wallet. It starts the backend if none is running, funds a maker and a taker, fills, sets the maker allowance to 0, refuses the same take, then restores the allowance and fills again. On the first run it writes `MAKER_SECRET` and `TAKER_SECRET` into `.env`. Those values are generated on the machine. Git ignores `.env`. `BACKED_URL` defaults to `http://127.0.0.1:8787`.

Local contract tests:

```bash
cargo test
```

## Testnet limits

This build is testnet only. Testnet USDC for the demo comes from selling XLM on AXIS. If the book cannot fill, the demo stops and points at the AXIS demo app.

AXIS may skip an unbacked maker in the quote. Backed still checks the orders the quote returns. If the book moves between preview and submit, the page shows the on-chain result. A timeout is unconfirmed. Check the transaction hash before submitting again.

A refused take still pays the network fee. USDC balances, and the maker XLM balance, stay where they were.
