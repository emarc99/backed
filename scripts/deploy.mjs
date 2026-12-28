// Build both contracts, upload them, deploy Backed to testnet and record the ids in
// deployments.json. Uses DEPLOYER_SECRET if set, otherwise a fresh friendbot account. The
// contract has no admin, so the deployer keeps no power over it.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  BASE_FEE,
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
const server = new rpc.Server(deployment.rpcUrl);
const release = path.join(root, "target", "wasm32v1-none", "release");
const DAY = 17_280;

const deployer = process.env.DEPLOYER_SECRET ? Keypair.fromSecret(process.env.DEPLOYER_SECRET) : Keypair.random();

async function send(operation, sorobanData) {
  const builder = new TransactionBuilder(await server.getAccount(deployer.publicKey()), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  }).addOperation(operation);
  if (sorobanData) builder.setSorobanData(sorobanData);
  const prepared = await server.prepareTransaction(builder.setTimeout(120).build());
  prepared.sign(deployer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`Submit failed: ${JSON.stringify(sent.errorResult)}`);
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
  await send(Operation.uploadContractWasm({ wasm }));
  const hash = createHash("sha256").update(wasm).digest();
  const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
  await send(
    Operation.extendFootprintTtl({ extendTo: 90 * DAY }),
    new SorobanDataBuilder().setReadOnly([codeKey]).build(),
  );
  return hash;
}

execFileSync("stellar", ["contract", "build"], { cwd: root, stdio: "inherit" });

const funded = await fetch(`https://friendbot.stellar.org/?addr=${deployer.publicKey()}`);
if (!funded.ok && !process.env.DEPLOYER_SECRET) throw new Error(`Friendbot failed: ${funded.status}`);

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

const updated = {
  ...deployment,
  backed: scValToNative(created.value),
  backedWasm: backedHash.toString("hex"),
  demoWalletWasm: walletHash.toString("hex"),
  // Preview simulates as this funded account when no wallet is connected. It never signs.
  simulator: deployer.publicKey(),
};
delete updated.staleWalletGuideAxis;
writeFileSync(deploymentPath, `${JSON.stringify(updated, null, 2)}\n`);
console.log(JSON.stringify({ backed: updated.backed, deployTx: created.hash, wasm: updated.backedWasm }, null, 2));
