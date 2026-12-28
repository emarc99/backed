# Agent instructions

Backed pays an exact USDC invoice with XLM on Stellar testnet, filled on the AXIS order book.

## Layout

- `contracts/backed/src/lib.rs`: `pay_invoice`, `invoice` and the constructor
- `contracts/backed/src/test.rs`: tests against the AXIS WASM in `contracts/backed/vendor/`
- `contracts/demo-wallet/`: minimal smart account used by the demo
- `server/`: AXIS quote, simulation and transaction building. No signing keys.
- `app/`: the same API as Next.js routes (Vercel)
- `web/`: static pages
- `scripts/demo.mjs`: staged smart-wallet payment on testnet
- `scripts/deploy.mjs`: build, upload and deploy, then write `deployments.json`

## How to run

```sh
npm install
npm test            # cargo test, then node --test
npm run demo        # testnet, no wallet needed
npm start           # http://127.0.0.1:8787
```

Env vars are listed in `.env.example`. `npm run demo` creates its own testnet keys in `.env`.

## Build

```sh
stellar contract build
```

Do not substitute `cargo build --target wasm32v1-none`.
