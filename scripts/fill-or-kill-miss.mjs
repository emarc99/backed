import {
  APPROVAL_TTL_LEDGERS,
  AxisApiClient,
  AxisContractClient,
  OrderKind,
  TradeDirection,
} from "@axis-markets/client";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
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

async function submitClassicOrSoroban(tx, keypair) {
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`Submit failed: ${sent.errorResult ?? sent.status}`);
  return waitFor(sent.hash);
}

async function waitFor(hash) {
  for (let i = 0; i < 30; i++) {
    const result = await server.getTransaction(hash);
    if (result.status === "SUCCESS" || result.status === "FAILED") return { hash, result };
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Transaction ${hash} was not confirmed`);
}

async function setUsdcAllowance(keypair, axisId, amount) {
  const source = await server.getAccount(keypair.publicKey());
  const { sequence } = await server.getLatestLedger();
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      new Contract(USDC).call(
        "approve",
        new Address(keypair.publicKey()).toScVal(),
        new Address(axisId).toScVal(),
        nativeToScVal(amount, { type: "i128" }),
        nativeToScVal(sequence + APPROVAL_TTL_LEDGERS, { type: "u32" }),
      ),
    )
    .setTimeout(60)
    .build();
  const confirmed = await submitClassicOrSoroban(tx, keypair);
  if (confirmed.result.status !== "SUCCESS") {
    throw new Error(`USDC allowance update failed: ${confirmed.hash}`);
  }
}

function diagnosticText(result) {
  return JSON.stringify(result, (_, value) => (typeof value === "bigint" ? value.toString() : value));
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
const { sequence: fundSequence } = await server.getLatestLedger();
const fundLiveUntil = fundSequence + APPROVAL_TTL_LEDGERS;

const [, usdcBought] = await makerClient.sell({
  kind: OrderKind.Fill,
  trader: maker.publicKey(),
  amount: 100_000_000n,
  selling: XLM,
  buying: USDC,
  price: fundPrice,
  orders: fundQuote.path[0].orders.map((id) => BigInt(id)),
  approve: { amount: 100_000_000n, liveUntil: fundLiveUntil, asset: XLM },
});

if (usdcBought < 10_000_000n) {
  throw new Error(`Maker received only ${usdcBought} USDC base units; the book could not fund the order`);
}

const orderAmount = 10_000_000n;
const makerPrice = 4_000_000_000_000_000_000n;
const { sequence: orderSequence } = await server.getLatestLedger();
const [, , orderId] = await makerClient.sell({
  kind: OrderKind.Limit,
  trader: maker.publicKey(),
  amount: orderAmount,
  selling: USDC,
  buying: XLM,
  price: makerPrice,
  orders: [],
  expires: 0,
  approve: { amount: orderAmount, liveUntil: orderSequence + APPROVAL_TTL_LEDGERS, asset: USDC },
});

if (!orderId) throw new Error("Maker limit order was not stored");

const order = await takerClient.order(orderId);
if (!order) throw new Error(`Posted order ${orderId} is missing`);

// Maker price is XLM per USDC. The taker sells XLM, so the limit is USDC per XLM.
const takerPrice = 10n ** 36n / order.price;
const sellXlm = (order.amount * order.price + 10n ** 18n - 1n) / 10n ** 18n;

// The client refuses a failed simulation before submit, so the trade is prepared while the maker can still pay.
const { sequence: tradeSequence } = await server.getLatestLedger();
const tradeLiveUntil = tradeSequence + APPROVAL_TTL_LEDGERS;
const nonce = (BigInt(Date.now()) << 22n) | BigInt(Math.floor(Math.random() * 0x3fffff));
const prepared = await takerClient.client.trade(
  {
    direction: TradeDirection.Sell,
    kind: OrderKind.FillOrKill,
    trader: taker.publicKey(),
    amount: sellXlm,
    selling: XLM,
    buying: USDC,
    price: takerPrice,
    orders: [orderId],
    nonce,
    expires: 0n,
    approve: { asset: XLM, amount: sellXlm, live_until: tradeLiveUntil },
  },
  { fee: takerClient.fee },
);
if (prepared.simulation?.error) {
  throw new Error(`FillOrKill simulation failed while the maker could pay: ${prepared.simulation.error}`);
}
await takerClient.updateTradeFootprint(
  prepared,
  {
    tokens: [XLM, USDC],
    passThrough: [USDC],
    receiver: taker.publicKey(),
    bought: USDC,
  },
  [orderId],
);
await prepared.sign();

await setUsdcAllowance(maker, axisId, 0n);

const sent = await server.sendTransaction(prepared.signed);
if (sent.status === "ERROR") throw new Error(`Submit failed: ${sent.errorResult ?? sent.status}`);
const missed = await waitFor(sent.hash);
if (missed.result.status !== "FAILED") {
  throw new Error(`Expected FillOrKill to fail on chain, got ${missed.result.status}: ${missed.hash}`);
}

const diagnostics = diagnosticText(missed.result.diagnosticEventsXdr ?? []);
const codes = [...diagnostics.matchAll(/"contract":(\d+)/g)].map((match) => Number(match[1]));
if (!codes.includes(709)) {
  throw new Error(`Expected 709 NotFilled, got ${codes.join(", ") || "no contract error"}: ${missed.hash}`);
}
if (diagnostics.includes("backed refusal")) {
  throw new Error(`FillOrKill diagnostics named a Backed refusal: ${missed.hash}`);
}

console.log(
  JSON.stringify(
    {
      axis: axisId,
      maker: maker.publicKey(),
      taker: taker.publicKey(),
      orderId: orderId.toString(),
      error: "709 NotFilled",
      namedOrder: false,
      hash: missed.hash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${missed.hash}`,
    },
    null,
    2,
  ),
);
