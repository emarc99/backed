import {
  APPROVAL_TTL_LEDGERS,
  AxisApiClient,
  AxisContractClient,
  OrderKind,
} from "@axis-markets/client";
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";

const API = "https://demo-api.axis.markets";
const RPC = "https://soroban-testnet.stellar.org";
const HORIZON = "https://horizon-testnet.stellar.org";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const horizon = new Horizon.Server(HORIZON);
const server = new rpc.Server(RPC);
const api = new AxisApiClient(API);

function signer(keypair) {
  return async (xdr, opts) => {
    const tx = TransactionBuilder.fromXDR(xdr, opts.networkPassphrase);
    tx.sign(keypair);
    return { signedTxXdr: tx.toXDR() };
  };
}

function clientFor(keypair, contractId) {
  return new AxisContractClient({
    publicKey: keypair.publicKey(),
    signTransaction: signer(keypair),
    rpcUrl: RPC,
    contractId,
    networkPassphrase: Networks.TESTNET,
  });
}

async function friendbot(keypair) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!res.ok) throw new Error(`Friendbot failed for ${keypair.publicKey()}: ${res.status}`);
}

async function addUsdcTrustline(keypair) {
  const account = await horizon.loadAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.changeTrust({
        asset: new Asset("USDC", USDC_ISSUER),
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  await horizon.submitTransaction(tx);
}

async function liveAxis() {
  const res = await fetch(`${API}/contract`);
  if (!res.ok) throw new Error(`AXIS contract lookup failed: ${res.status}`);
  const body = await res.json();
  if (body.frozen) throw new Error("AXIS testnet is frozen");
  return body.address;
}

async function quoteSell(sellingAsset, buyingAsset, amount) {
  const quote = await api.quoteSell({ sellingAsset, buyingAsset, amount: amount.toString() });
  if (quote.status !== "success" || !quote.paths?.length) {
    throw new Error(`AXIS quote failed: ${quote.status ?? "unknown"} ${quote.error ?? ""}`.trim());
  }
  const direct = quote.paths.find((path) => path.path?.length === 1 && path.path[0].buying === USDC);
  if (!direct) throw new Error("AXIS quote returned no direct USDC/XLM path");
  return direct;
}

const axisId = await liveAxis();
const maker = Keypair.random();
const taker = Keypair.random();
await friendbot(maker);
await friendbot(taker);
await addUsdcTrustline(maker);
await addUsdcTrustline(taker);

const makerClient = clientFor(maker, axisId);
const takerClient = clientFor(taker, axisId);

await makerClient.requote(USDC, XLM);

const fundQuote = await quoteSell("XLM", `USDC:${USDC_ISSUER}`, 100_000_000n);
const fundPrice = 100n;
const { sequence } = await server.getLatestLedger();
const liveUntil = sequence + APPROVAL_TTL_LEDGERS;

const [, usdcBought] = await makerClient.sell({
  kind: OrderKind.Fill,
  trader: maker.publicKey(),
  amount: 100_000_000n,
  selling: XLM,
  buying: USDC,
  price: fundPrice,
  orders: fundQuote.path[0].orders.map((id) => BigInt(id)),
  approve: { amount: 100_000_000n, liveUntil, asset: XLM },
});

if (usdcBought < 10_000_000n) {
  throw new Error(`Maker received only ${usdcBought} USDC base units; the book could not fund the order`);
}

const orderAmount = 10_000_000n;
const makerPrice = 4_000_000_000_000_000_000n;
const [, , orderId] = await makerClient.sell({
  kind: OrderKind.Limit,
  trader: maker.publicKey(),
  amount: orderAmount,
  selling: USDC,
  buying: XLM,
  price: makerPrice,
  orders: [],
  expires: 0,
  approve: { amount: orderAmount, liveUntil, asset: USDC },
});

if (!orderId) throw new Error("Maker limit order was not stored");

const order = await takerClient.order(orderId);
if (!order) throw new Error(`Posted order ${orderId} is missing`);

// Maker price is XLM per USDC. The taker sells XLM, so the limit is USDC per XLM.
const takerPrice = 10n ** 36n / order.price;
const sellXlm = (order.amount * order.price + 10n ** 18n - 1n) / 10n ** 18n;

const [sold, bought, remainder] = await takerClient.sell({
  kind: OrderKind.FillOrKill,
  trader: taker.publicKey(),
  amount: sellXlm,
  selling: XLM,
  buying: USDC,
  price: takerPrice,
  orders: [orderId],
  approve: { amount: sellXlm, liveUntil, asset: XLM },
});

if (remainder) throw new Error(`FillOrKill left a remainder order ${remainder}`);

const latest = await horizon.transactions().forAccount(taker.publicKey()).order("desc").limit(1).call();
const hash = latest.records[0]?.hash;
if (!hash) throw new Error("FillOrKill submitted, but Horizon returned no transaction hash");

console.log(
  JSON.stringify(
    {
      axis: axisId,
      maker: maker.publicKey(),
      taker: taker.publicKey(),
      orderId: orderId.toString(),
      sold: sold.toString(),
      bought: bought.toString(),
      hash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${hash}`,
    },
    null,
    2,
  ),
);
