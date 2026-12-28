const walletKey = "backed.address";

const REASONS = {
  "already-paid": "This invoice is already paid.",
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
  return (BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7))).toString();
}

function fromStroops(value) {
  const amount = BigInt(value);
  const whole = amount / 10_000_000n;
  const frac = (amount % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  return res.json();
}

function shortAddress(address) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function storedAddress() {
  return localStorage.getItem(walletKey);
}

function setWallet(address) {
  const wallet = document.getElementById("wallet");
  const button = document.getElementById("connect-btn");
  if (address) {
    localStorage.setItem(walletKey, address);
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
  if (!freighter?.isConnected || !freighter.isAllowed || !freighter.getAddress) return storedAddress();
  const connected = await freighter.isConnected();
  if (!connected.isConnected) return storedAddress();
  const allowed = await freighter.isAllowed();
  if (!allowed.isAllowed) return storedAddress();
  const network = await freighter.getNetwork();
  if (network.network !== "TESTNET") return storedAddress();
  const got = await freighter.getAddress();
  if (got.address) setWallet(got.address);
  return got.address || storedAddress();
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

window.backedSite = { api, connectWallet, fromStroops, reasonText, restoreWallet, shortAddress, storedAddress, toStroops };

markNav();
setWallet(storedAddress());
document.getElementById("connect-btn")?.addEventListener("click", () => {
  connectWallet().catch((error) => walletError(error.message));
});
restoreWallet().catch(() => {});
