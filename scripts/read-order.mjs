import { AxisApiClient, AxisContractClient } from "@axis-markets/client";
import { Networks } from "@stellar/stellar-sdk";

const API = "https://demo-api.axis.markets";
const RPC = "https://soroban-testnet.stellar.org";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const live = await fetch(`${API}/contract`).then((res) => {
  if (!res.ok) throw new Error(`AXIS contract lookup failed: ${res.status}`);
  return res.json();
});

const api = new AxisApiClient(API);
const quote = await api.quoteSell({
  sellingAsset: "XLM",
  buyingAsset: `USDC:${USDC_ISSUER}`,
  amount: "100000000",
});

if (quote.status !== "success" || !quote.paths?.[0]?.path?.[0]?.orders?.length) {
  throw new Error(`No USDC/XLM quote to read an order from: ${quote.status ?? "unknown"}`);
}

const orderId = BigInt(quote.paths[0].path[0].orders[0]);
const client = new AxisContractClient({
  rpcUrl: RPC,
  contractId: live.address,
  networkPassphrase: Networks.TESTNET,
});

const order = await client.order(orderId);
if (!order) {
  throw new Error(`AXIS order ${orderId} is missing or expired`);
}

console.log(
  JSON.stringify(
    {
      axis: live.address,
      frozen: live.frozen,
      orderId: orderId.toString(),
      owner: order.owner,
      selling: order.selling,
      buying: order.buying,
      amount: order.amount.toString(),
      price: order.price.toString(),
      expires: order.expires.toString(),
    },
    null,
    2,
  ),
);
