// Only show a connected account after Freighter confirms access on testnet.
let walletAddress = null;

const REASONS = {
  "already-paid": "This invoice is already paid.",
  "not-issued": "The merchant has not issued this invoice. Ask for a signed invoice link.",
  "amount-mismatch": "The amount does not match the issued invoice. Check the link with the merchant.",
  "already-issued": "This invoice ID is already issued. Use the original amount or choose a new ID.",
  "setup-required": "Invoice issuance and payment are not set up on this testnet deployment yet.",
  "merchant-cannot-receive": "The merchant cannot receive USDC yet. Their account needs a USDC trustline.",
  "not-filled": "AXIS cannot fill this amount within your maximum XLM right now. Raise the maximum or try again.",
  "quote-failed": "AXIS has no quote for this amount right now. Try a smaller amount or try again.",
  "insufficient-xlm": "Your XLM balance is too low for the maximum amount.",
  // The SDK reports a busy RPC the same way as a missing account, so name both.
  "account-not-funded": "Could not load the account. If it is new, fund it with Friendbot; otherwise try again in a moment.",
  "server-error": "The server could not finish this request.",
};

function reasonText(body) {
  return REASONS[body?.reason] ?? body?.detail ?? "The payment could not be prepared.";
}

function toStroops(value) {
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) throw new Error("Enter an amount with at most 7 decimal places.");
  const [whole, frac = ""] = text.split(".");
  const amount = BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7));
  if (amount === 0n) throw new Error("Enter an amount above zero.");
  return amount.toString();
}

function fromStroops(value) {
  const amount = BigInt(value);
  const whole = amount / 10_000_000n;
  const frac = (amount % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  return res.json();
}

async function readInvoice(merchant, invoice, legacy = false) {
  const query = new URLSearchParams({ merchant, invoice });
  if (legacy) query.set("legacy", "1");
  return api(`/invoice?${query}`).catch(() => ({ ok: false, reason: "server-error" }));
}

// Links and cached previews are not the source of the amount due.
function invoiceProblem(status, expectedUsdc) {
  if (!status?.ok) return reasonText(status);
  if (status.issued !== true) return REASONS["not-issued"];
  if (typeof status.usdc !== "string" || !/^[1-9]\d*$/.test(status.usdc) || typeof status.paid !== "boolean") {
    return "Could not verify the issued invoice. Check again in a moment.";
  }
  if (expectedUsdc !== undefined && status.usdc !== expectedUsdc) return REASONS["amount-mismatch"];
  if (status.paid && status.receipt?.usdc !== status.usdc) return "The receipt does not match the issued invoice.";
  return null;
}

function shortAddress(address) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function storedAddress() {
  return walletAddress;
}

function setWallet(address) {
  const wallet = document.getElementById("wallet");
  const button = document.getElementById("connect-btn");
  walletAddress = address;
  if (address) {
    if (wallet) wallet.textContent = shortAddress(address);
    if (button) button.textContent = "Freighter connected";
  } else if (wallet) {
    wallet.textContent = "No wallet";
  }
  window.dispatchEvent(new CustomEvent("backed-wallet", { detail: address }));
}

function walletError(detail) {
  window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail }));
}

function markNav() {
  const path = location.pathname.replace(/\.html$/, "") || "/";
  const inPayment = ["/pay", "/take", "/makers", "/receipt"].includes(path);
  for (const link of document.querySelectorAll(".nav a")) {
    const href = link.getAttribute("href");
    if (href === path || (inPayment && href === "/pay")) link.setAttribute("aria-current", "page");
  }
}

async function restoreWallet() {
  const freighter = window.freighterApi;
  if (!freighter?.isConnected || !freighter.isAllowed || !freighter.getAddress) return null;
  const connected = await freighter.isConnected();
  if (!connected.isConnected) return null;
  const allowed = await freighter.isAllowed();
  if (!allowed.isAllowed) return null;
  const network = await freighter.getNetwork();
  if (network.network !== "TESTNET") return null;
  const got = await freighter.getAddress();
  if (got.address) setWallet(got.address);
  return got.address || null;
}

async function connectWallet() {
  const button = document.getElementById("connect-btn");
  const freighter = window.freighterApi;
  const connected = freighter ? await freighter.isConnected() : null;
  if (!connected?.isConnected) {
    if (button) button.textContent = "Install Freighter";
    walletError("Install Freighter and switch it to testnet.");
    return null;
  }
  if (button) button.textContent = "Waiting for Freighter";
  const access = await freighter.requestAccess();
  if (access.error || !access.address) {
    if (button) button.textContent = "Connect Freighter";
    walletError(access.error?.message ?? "Freighter did not return an address.");
    return null;
  }
  const network = await freighter.getNetwork();
  if (network.network !== "TESTNET") {
    if (button) button.textContent = "Connect Freighter";
    walletError("Switch Freighter to testnet.");
    return null;
  }
  setWallet(access.address);
  return access.address;
}

window.backedSite = { api, connectWallet, fromStroops, invoiceProblem, readInvoice, reasonText, restoreWallet, shortAddress, storedAddress, toStroops };

markNav();
document.getElementById("connect-btn")?.addEventListener("click", () => {
  connectWallet().catch((error) => walletError(error.message));
});
restoreWallet().catch(() => {});
