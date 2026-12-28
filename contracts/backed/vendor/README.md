# Vendored AXIS contract

`axis_orderbook.wasm` is the AXIS order-book contract, unmodified, as deployed on Stellar testnet
(`CCS2SLLUZL6NTDK6FJWACLR3ZBO6I6F4C5SUYKF47GHMV576NZS5AXIS`). Mainnet runs the same bytes.

- SHA-256: `d6cfa312819aecce6ced38499ac27c2fdf7cf8f549f915b346264ac2346b0cf9`
- Source: <https://github.com/axis-markets/orderbook> (MIT, see `LICENSE-AXIS`)
- Fetched with `stellar contract fetch --id CCS2...AXIS --network testnet`

Backed generates its AXIS client from this file, and the contract tests run against it instead of
a mock.
