import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AxisApiClient, AxisContractClient } from "@axis-markets/client";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { previewOrders } from "./backing.mjs";

const NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const root = path.dirname(fileURLToPath(import.meta.url));
const deployment = JSON.parse(await readFile(path.join(root, "..", "deployments.json"), "utf8"));
const api = new AxisApiClient(deployment.axisApi);
const server = new rpc.Server(deployment.rpcUrl);
const reader = new AxisContractClient({
  rpcUrl: deployment.rpcUrl,
  contractId: deployment.axis,
  networkPassphrase: Networks.TESTNET,
});

const ERRORS = {
  1: "invalid-amount",
  2: "empty-orders",
  3: "duplicate-order",
  4: "too-many-orders",
  5: "missing",
  6: "wrong-pair",
  7: "worse-price",
  8: "unbacked",
  9: "cannot-fill",
  10: "below-minimum",
  11: "remainder-left",
};

async function liveAxis() {
  const res = await fetch(`${deployment.axisApi}/contract`);
  if (!res.ok) throw new Error(`AXIS lookup failed: ${res.status}`);
  const body = await res.json();
  if (body.address !== deployment.axis) {
    throw new Error(`Live AXIS id ${body.address} differs from the pinned id`);
  }
  if (body.frozen) throw new Error("AXIS testnet is frozen");
  return body;
}

async function tokenView(contractId, method, args) {
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(new Account(NULL_ACCOUNT, "0"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

async function makerFunds(owner) {
  const balance = await tokenView(deployment.usdc, "balance", [new Address(owner).toScVal()]);
  const allowance = await tokenView(deployment.usdc, "allowance", [
    new Address(owner).toScVal(),
    new Address(deployment.axis).toScVal(),
  ]);
  return { balance: BigInt(balance), allowance: BigInt(allowance) };
}

async function quoteDirect(amount) {
  const quote = await api.quoteSell({
    sellingAsset: "XLM",
    buyingAsset: `USDC:${deployment.usdcIssuer}`,
    amount: amount.toString(),
    direct: true,
  });
  if (quote.status !== "success") {
    return { ok: false, reason: "quote-failed", detail: quote.error ?? quote.status };
  }
  const direct = quote.paths.find((item) => item.path?.length === 1 && item.path[0].buying === deployment.usdc);
  if (!direct) return { ok: false, reason: "quote-failed", detail: "No direct USDC/XLM path" };
  return { ok: true, path: direct };
}

async function preview(body) {
  const sellXlm = BigInt(body.sellXlm);
  const minUsdc = BigInt(body.minUsdc);
  if (sellXlm <= 0n || minUsdc <= 0n) return { ok: false, reason: "invalid-amount" };

  await liveAxis();
  const quoted = await quoteDirect(sellXlm);
  if (!quoted.ok) return quoted;

  const ids = quoted.path.path[0].orders.map((id) => BigInt(id));
  if (ids.length === 0) return { ok: false, reason: "quote-failed", detail: "Quote listed no orders" };
  if (ids.length > 20) return { ok: false, reason: "too-many-orders" };

  const orders = [];
  const balances = new Map();
  for (const id of ids) {
    const order = await reader.order(id);
    if (!order) return { ok: false, reason: "missing", orderId: id.toString() };
    if (order.selling !== deployment.usdc || order.buying !== deployment.xlm) {
      return { ok: false, reason: "wrong-pair", orderId: id.toString() };
    }
    if (!balances.has(order.owner)) balances.set(order.owner, await makerFunds(order.owner));
    orders.push({
      id: id.toString(),
      owner: order.owner,
      amount: BigInt(order.amount),
      price: BigInt(order.price),
    });
  }

  return previewOrders({
    orders,
    sellXlm,
    minUsdc,
    axisId: deployment.axis,
    balances,
  });
}

function orderIdFromSimulation(sim) {
  const blobs = [];
  if (sim.error) blobs.push(String(sim.error));
  for (const event of sim.events ?? []) {
    try {
      blobs.push(typeof event === "string" ? event : JSON.stringify(event));
    } catch {
      blobs.push(String(event));
    }
  }
  const text = blobs.join("\n");
  const named = text.match(/backed refusal[\s\S]{0,80}?(\d{2,})/);
  if (named) return named[1];
  return null;
}

function refusalFromSimulation(sim) {
  const text = sim.error ?? "";
  const events = JSON.stringify(sim.events ?? []);
  const namedByBacked = events.includes("backed refusal") || events.includes(`"symbol":"take"`);
  const codeMatch = text.match(/Error\(Contract, #(\d+)\)/);
  const code = codeMatch ? Number(codeMatch[1]) : null;
  const fromBacked = namedByBacked && code !== null && ERRORS[code] && !events.includes("transfer_from");
  return {
    ok: false,
    reason: fromBacked ? ERRORS[code] : "simulation-failed",
    orderId: orderIdFromSimulation(sim),
    detail: text,
  };
}

function namedOrderFromDiagnostics(tx) {
  const text = JSON.stringify(tx.diagnosticEventsXdr ?? [], (_, value) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  const logged = text.match(/backed refusal[\s\S]{0,120}?(\d{2,})/);
  if (logged) return logged[1];
  const take = text.match(/"symbol":"take"[\s\S]{0,500}?"u128":"(\d+)"/);
  const ids = [...text.matchAll(/"symbol":"take"[\s\S]{0,800}?"vec":\[(.*?)\]/g)];
  if (ids.length === 1) {
    const found = [...ids[0][1].matchAll(/"u128":"(\d+)"/g)].map((match) => match[1]);
    if (found.length === 1) return found[0];
  }
  return take ? take[1] : null;
}

function contractError(tx) {
  const text = JSON.stringify(tx.diagnosticEventsXdr ?? []);
  const match = text.match(/"contract":(\d+)/);
  return match ? Number(match[1]) : null;
}

async function takeResult(body) {
  if (!body.hash) return { ok: false, reason: "invalid-amount", detail: "hash is required" };
  const tx = await server.getTransaction(body.hash);
  if (tx.status === "NOT_FOUND") return { ok: false, status: "NOT_FOUND" };
  if (tx.status === "SUCCESS") {
    const value = scValToNative(tx.returnValue);
    return {
      ok: true,
      status: "SUCCESS",
      sold: value[0].toString(),
      bought: value[1].toString(),
    };
  }
  let orderId = namedOrderFromDiagnostics(tx);
  let reason = ERRORS[contractError(tx)] ?? "refused";
  if (body.trader && body.sellXlm && body.minUsdc) {
    const checked = await preview(body);
    if (!checked.ok && checked.orderId) {
      orderId = checked.orderId;
      reason = checked.reason ?? reason;
    }
  }
  return { ok: false, status: "FAILED", reason, orderId };
}

async function prepare(body) {
  if (!body.trader) return { ok: false, reason: "invalid-amount", detail: "trader is required" };
  const checked = await preview(body);
  if (!checked.ok) return checked;

  const source = await server.getAccount(body.trader);
  const { sequence } = await server.getLatestLedger();
  const liveUntil = sequence + 1_000;
  const contract = new Contract(deployment.backed);
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      contract.call(
        "take",
        new Address(body.trader).toScVal(),
        nativeToScVal(BigInt(body.sellXlm), { type: "i128" }),
        nativeToScVal(BigInt(body.minUsdc), { type: "i128" }),
        nativeToScVal(
          checked.orders.map((order) => BigInt(order.id)),
          { type: "u128" },
        ),
        nativeToScVal(liveUntil, { type: "u32" }),
      ),
    )
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const refusal = refusalFromSimulation(sim);
    if (!refusal.orderId && checked.orders.length === 1) refusal.orderId = checked.orders[0].id;
    return refusal;
  }

  const prepared = rpc.assembleTransaction(tx, sim).build();
  const auth = (sim.result?.auth ?? []).map((entry) =>
    (typeof entry.toXDR === "function" ? entry : xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64")).toXDR("base64"),
  );
  return {
    ok: true,
    xdr: prepared.toXDR(),
    auth,
    networkPassphrase: Networks.TESTNET,
    preview: checked,
  };
}

function send(res, status, body) {
  const data = JSON.stringify(body, (_, value) => (typeof value === "bigint" ? value.toString() : value));
  res.writeHead(status, { "content-type": "application/json" });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8") || "{}";
  return JSON.parse(raw);
}

const webRoot = path.join(root, "..", "web");
const port = Number(process.env.PORT || 8787);

createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") {
      const live = await liveAxis();
      send(res, 200, {
        network: "testnet",
        backed: deployment.backed,
        axis: deployment.axis,
        usdc: deployment.usdc,
        xlm: deployment.xlm,
        frozen: live.frozen,
        staleWalletGuideAxis: deployment.staleWalletGuideAxis,
        rpcUrl: deployment.rpcUrl,
      });
      return;
    }
    if (req.method === "POST" && (req.url === "/preview" || req.url === "/prepare" || req.url === "/result")) {
      const body = await readBody(req);
      if (req.url === "/preview") send(res, 200, await preview(body));
      else if (req.url === "/prepare") send(res, 200, await prepare(body));
      else send(res, 200, await takeResult(body));
      return;
    }
    if (req.method === "GET" && req.url === "/freighter-api.js") {
      const file = path.join(root, "..", "node_modules", "@stellar", "freighter-api", "build", "index.min.js");
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(await readFile(file));
      return;
    }
    if (req.method === "GET" && existsSync(webRoot)) {
      const urlPath = (req.url ?? "/").split("?")[0];
      const pages = {
        "/": "index.html",
        "/take": "take.html",
        "/makers": "makers.html",
        "/receipt": "receipt.html",
        "/how": "how.html",
        "/proof": "proof.html",
      };
      const relative = pages[urlPath] ?? urlPath.replace(/^\/+/, "");
      const file = path.resolve(webRoot, relative);
      const rootPath = path.resolve(webRoot);
      if (file.startsWith(rootPath + path.sep) || file === rootPath) {
        try {
          const info = await stat(file);
          if (info.isFile()) {
            const ext = path.extname(file);
            const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
            const body = await readFile(file);
            res.writeHead(200, { "content-type": types[ext] ?? "application/octet-stream" });
            res.end(body);
            return;
          }
        } catch {
          // Missing files fall through to the 404 below.
        }
      }
    }
    send(res, 404, { ok: false, reason: "not-found" });
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    send(res, 500, { ok: false, reason: "request-failed", detail: error.message });
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Backed backend on http://127.0.0.1:${port}`);
});
