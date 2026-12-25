const walletKey = "backed.address";

function shortAddress(address) {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function storedAddress() {
  return sessionStorage.getItem(walletKey);
}

function setWallet(address) {
  const wallet = document.getElementById("wallet");
  const button = document.getElementById("connect-btn");
  if (address) {
    sessionStorage.setItem(walletKey, address);
    if (wallet) wallet.textContent = shortAddress(address);
    if (button) button.textContent = "Freighter connected";
  } else if (wallet) {
    wallet.textContent = "No wallet";
  }
  window.dispatchEvent(new CustomEvent("backed-wallet", { detail: address }));
}

function showToast(kind, text, hash) {
  let toast = document.getElementById("toast");
  if (!toast) {
    toast = document.createElement("aside");
    toast.id = "toast";
    toast.setAttribute("role", "status");
    document.body.append(toast);
  }
  toast.hidden = false;
  toast.dataset.kind = kind;
  toast.replaceChildren();
  const message = document.createElement("p");
  message.textContent = text;
  toast.append(message);
  if (hash) {
    const link = document.createElement("a");
    link.href = `https://stellar.expert/explorer/testnet/tx/${hash}`;
    link.textContent = `${hash.slice(0, 8)}…${hash.slice(-6)}`;
    toast.append(link);
  }
}

function hideToast() {
  document.getElementById("toast")?.remove();
}

function markNav() {
  const path = location.pathname.replace(/\.html$/, "") || "/";
  for (const link of document.querySelectorAll(".nav a")) {
    const href = link.getAttribute("href");
    if (href === path || (path === "/makers" && href === "/take") || (path === "/receipt" && href === "/take")) {
      link.setAttribute("aria-current", "page");
    }
  }
}

async function loadHealth() {
  const res = await fetch("/health");
  if (!res.ok) throw new Error("Health check failed");
  const health = await res.json();
  window.backedHealth = health;
  const set = (id, value) => {
    const node = document.getElementById(id);
    if (!node || !value) return;
    node.textContent = value;
    if (node.tagName === "A") {
      node.href = `https://stellar.expert/explorer/testnet/contract/${value}`;
    }
  };
  set("axis-id", health.axis);
  set("backed-id", health.backed);
  set("stale-id", health.staleWalletGuideAxis);
  set("usdc-id", health.usdc);
  set("xlm-id", health.xlm);
  return health;
}

async function restoreWallet() {
  const api = window.freighterApi;
  if (!api?.isConnected || !api.isAllowed || !api.getAddress) return storedAddress();
  const connected = await api.isConnected();
  if (!connected.isConnected) return storedAddress();
  const allowed = await api.isAllowed();
  if (!allowed.isAllowed) return storedAddress();
  const network = await api.getNetwork();
  if (network.network !== "TESTNET") return storedAddress();
  const got = await api.getAddress();
  if (got.address) setWallet(got.address);
  return got.address || storedAddress();
}

async function connectWallet() {
  const button = document.getElementById("connect-btn");
  const api = window.freighterApi;
  if (!api) {
    if (button) button.textContent = "Install Freighter";
    window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail: "Install Freighter and switch it to testnet." }));
    return null;
  }
  const connected = await api.isConnected();
  if (!connected.isConnected) {
    if (button) button.textContent = "Install Freighter";
    window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail: "Install Freighter and switch it to testnet." }));
    return null;
  }
  if (button) button.textContent = "Waiting for Freighter";
  const access = await api.requestAccess();
  if (access.error || !access.address) {
    if (button) button.textContent = "Connect Freighter";
    window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail: access.error?.message ?? "Freighter did not return an address." }));
    return null;
  }
  const network = await api.getNetwork();
  if (network.network !== "TESTNET") {
    if (button) button.textContent = "Connect Freighter";
    window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail: "Switch Freighter to testnet." }));
    return null;
  }
  setWallet(access.address);
  return access.address;
}

markNav();
setWallet(storedAddress());
document.getElementById("connect-btn")?.addEventListener("click", () => {
  connectWallet().catch((error) => {
    window.dispatchEvent(new CustomEvent("backed-wallet-error", { detail: error.message }));
  });
});
restoreWallet().catch(() => {});
loadHealth().catch(() => {});

window.backedSite = { storedAddress, connectWallet, restoreWallet, shortAddress, showToast, hideToast };
