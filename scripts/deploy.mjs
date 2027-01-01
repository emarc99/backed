// Create a separate v2 testnet instance with disposable faucet funds. Never overwrite
// the legacy deployment or load a local signing key.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const deploymentPath = path.join(root, "deployments.json");
const deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));
if (deployment.network !== "testnet" || deployment.rpcUrl !== "https://soroban-testnet.stellar.org") {
  throw new Error("Deployment is restricted to the public Stellar testnet.");
}
const server = new rpc.Server(deployment.rpcUrl, { timeout: 20000 });
const release = path.join(root, "target", "wasm32v1-none", "release");
const DAY = 17_280;

const deployer = Keypair.random();

async function send(operation, sorobanData) {
  const builder = new TransactionBuilder(await server.getAccount(deployer.publicKey()), {
    fee: "10000",
    networkPassphrase: Networks.TESTNET,
  }).addOperation(operation);
  if (sorobanData) builder.setSorobanData(sorobanData);
  const tx = builder.setTimeout(120).build();
  let prepared;
  for (let attempt = 0; !prepared; attempt++) {
    try {
      prepared = await server.prepareTransaction(tx);
    } catch (error) {
      if (attempt >= 3 || !/queue full|429|503|504/i.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  prepared.sign(deployer);
  const sent = await server.sendTransaction(prepared);
  if (!["PENDING", "DUPLICATE"].includes(sent.status)) throw new Error(`Submit failed: ${sent.status}`);
  for (let i = 0; i < 60; i++) {
    const found = await server.getTransaction(sent.hash);
    if (found.status === "SUCCESS") return { hash: sent.hash, value: found.returnValue };
    if (found.status === "FAILED") throw new Error(`Transaction ${sent.hash} failed`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Transaction ${sent.hash} was not confirmed`);
}

async function upload(name) {
  const wasm = readFileSync(path.join(release, name));
  const hash = createHash("sha256").update(wasm).digest();
  const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
  if ((await server.getLedgerEntries(codeKey)).entries.length) return hash;
  await send(Operation.uploadContractWasm({ wasm }));
  await send(
    Operation.extendFootprintTtl({ extendTo: 90 * DAY }),
    new SorobanDataBuilder().setReadOnly([codeKey]).build(),
  );
  return hash;
}

execFileSync("stellar", ["contract", "build"], { cwd: root, stdio: "inherit" });

const funded = await fetch(`https://friendbot.stellar.org/?addr=${deployer.publicKey()}`, { signal: AbortSignal.timeout(30000) });
if (!funded.ok) throw new Error(`Friendbot failed: ${funded.status}`);
console.log("Funded disposable testnet deployer. Checking contract code…");

const backedHash = await upload("backed.wasm");
const walletHash = await upload("demo_wallet.wasm");
const created = await send(
  Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash: backedHash,
    salt: randomBytes(32),
    constructorArgs: [
      new Address(deployment.axis).toScVal(),
      new Address(deployment.xlm).toScVal(),
      new Address(deployment.usdc).toScVal(),
    ],
  }),
);

console.log(`Deployment: ${created.hash}\nBacked WASM: ${backedHash.toString("hex")}`);
console.log(`BACKED_V2_ID=${scValToNative(created.value)}\nDEMO_WALLET_WASM=${walletHash.toString("hex")}`);
