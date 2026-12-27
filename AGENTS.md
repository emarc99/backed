# Agent instructions

Backed is a Soroban checkout and fault-isolating router for AXIS on Stellar testnet.

## Layout

- `contracts/backed/src/lib.rs` — contract entrypoints
- `contracts/backed/src/verify.rs` — the order walker used by takes and `inspect_path`
- `contracts/backed/src/settle.rs` — AXIS `trade` / `swap` and allowance restore
- `contracts/backed/src/tests/` — host-side unit tests
- `server/` — preview, prepare, and result handlers. No signing key.
- `web/` — pages
- `scripts/demo.mjs` — staged mechanism test

## Build

From the workspace root:

```sh
stellar contract build --package backed
```

That writes `target/wasm32v1-none/release/backed.wasm`. Do not substitute `cargo build --target wasm32v1-none`.

## Test

```sh
cargo test
npm test
node --test server/backing.test.mjs
```

## Demo

```sh
npm install
npm run demo
```

`npm run demo` is a staged mechanism test. It funds two makers, prepares a two-order take while both are backed, clears the second maker’s allowance, and requires the on-chain refusal to name that order at index 1 with trade balances unchanged. It then evicts that order and fills a smaller take against the first maker, and runs one `pay_exact_out` exact-USDC fill.

## Local pages

```sh
npm start
```

Open `http://127.0.0.1:8787`. Signing needs Freighter on testnet. The live site is `https://backed-hazel.vercel.app`.
