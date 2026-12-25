const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");
const previewEl = document.getElementById("preview");
const rowsEl = document.getElementById("order-rows");
const resultEl = document.getElementById("result");
const signBtn = document.getElementById("sign-btn");
const connectBtn = document.getElementById("connect-btn");

const labels = {
  idle: "Idle",
  quoting: "Quoting",
  "preview-ready": "Preview ready",
  "preview-refused": "Preview refused",
  "waiting-freighter": "Waiting for Freighter",
  submitted: "Submitted",
  filled: "Filled",
  "refused-on-chain": "Refused on chain",
  unconfirmed: "Unconfirmed",
  "request-failed": "Request failed",
};

let health = null;
let address = null;
let preview = null;

function setState(state, detail) {
  statusEl.dataset.state = state;
  statusEl.textContent = labels[state] ?? state;
  detailEl.textContent = detail ?? "";
}

function stroops(value) {
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) throw new Error("Enter an amount with at most 7 decimal places");
  const [whole, frac = ""] = text.split(".");
  return (BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7))).toString();
}

function fromStroops(value) {
  const amount = BigInt(value);
  const whole = amount / 10_000_000n;
  const frac = (amount % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${frac}`;
}

async function loadHealth() {
  const res = await fetch("/health");
  if (!res.ok) throw new Error("Health check failed");
  health = await res.json();
  document.getElementById("axis-id").textContent = health.axis;
  document.getElementById("stale-id").textContent = health.staleWalletGuideAxis;
}

function showPreview(body) {
  preview = body;
  rowsEl.replaceChildren();
  if (!body.ok) {
    previewEl.hidden = true;
    signBtn.disabled = true;
    const named = body.orderId
      ? body.reason === "unbacked"
        ? ` Order ${body.orderId} cannot pay.`
        : ` Order ${body.orderId} was refused.`
      : "";
    const requestFailed = body.reason === "quote-failed" || body.reason === "request-failed";
    setState(requestFailed ? "request-failed" : "preview-refused", `${body.reason}.${named} ${body.detail ?? ""}`.trim());
    return;
  }
  for (const order of body.orders) {
    const row = document.createElement("tr");
    for (const value of [order.id, fromStroops(order.amount), fromStroops(order.bought)]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    rowsEl.append(row);
  }
  previewEl.hidden = false;
  signBtn.disabled = !address;
  setState("preview-ready", `Expected USDC ${fromStroops(body.expectedUsdc)}.`);
}

async function rpc(method, params) {
  const res = await fetch(health.rpcUrl ?? "https://soroban-testnet.stellar.org", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message ?? "RPC request failed");
  return body.result;
}

async function waitForTransaction(hash) {
  for (let i = 0; i < 20; i++) {
    const result = await rpc("getTransaction", { hash });
    if (result.status === "SUCCESS" || result.status === "FAILED") return result;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { status: "NOT_FOUND" };
}

function showResult(kind, title, body, hash) {
  resultEl.hidden = false;
  resultEl.dataset.kind = kind;
  document.getElementById("result-title").textContent = title;
  document.getElementById("result-body").textContent = body;
  const hashEl = document.getElementById("result-hash");
  hashEl.replaceChildren();
  if (hash) {
    const link = document.createElement("a");
    link.href = `https://stellar.expert/explorer/testnet/tx/${hash}`;
    link.textContent = hash;
    hashEl.append(link);
  }
}

document.getElementById("take-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  resultEl.hidden = true;
  setState("quoting", "Reading the AXIS quote and each maker balance.");
  try {
    const body = await fetch("/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trader: address,
        sellXlm: stroops(document.getElementById("sell-xlm").value),
        minUsdc: stroops(document.getElementById("min-usdc").value),
      }),
    }).then((res) => res.json());
    showPreview(body);
  } catch (error) {
    setState("request-failed", error.message);
  }
});

connectBtn.addEventListener("click", async () => {
  const api = window.freighterApi;
  if (!api) {
    setState("request-failed", "Install Freighter and switch it to testnet.");
    return;
  }
  const connected = await api.isConnected();
  if (!connected.isConnected) {
    setState("request-failed", "Install Freighter and switch it to testnet.");
    return;
  }
  setState("waiting-freighter", "Approve the Freighter connection.");
  const access = await api.requestAccess();
  if (access.error || !access.address) {
    setState("request-failed", access.error?.message ?? "Freighter did not return an address.");
    return;
  }
  const network = await api.getNetwork();
  if (network.network !== "TESTNET") {
    setState("request-failed", "Switch Freighter to testnet.");
    return;
  }
  address = access.address;
  connectBtn.textContent = "Freighter connected";
  signBtn.disabled = !(preview && preview.ok);
  setState(preview?.ok ? "preview-ready" : "idle", `Connected ${address}.`);
});

signBtn.addEventListener("click", async () => {
  if (!address || !preview?.ok) return;
  resultEl.hidden = true;
  setState("waiting-freighter", "Preparing the unsigned take.");
  try {
    const prepared = await fetch("/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trader: address,
        sellXlm: stroops(document.getElementById("sell-xlm").value),
        minUsdc: stroops(document.getElementById("min-usdc").value),
      }),
    }).then((res) => res.json());
    if (!prepared.ok) {
      showPreview(prepared);
      return;
    }
    setState("waiting-freighter", "Sign the take in Freighter.");
    const signed = await window.freighterApi.signTransaction(prepared.xdr, {
      networkPassphrase: prepared.networkPassphrase,
      address,
    });
    if (signed.error || !signed.signedTxXdr) {
      const message = signed.error?.message || signed.error || "Freighter did not sign the take.";
      setState("request-failed", String(message));
      return;
    }
    const sent = await rpc("sendTransaction", { transaction: signed.signedTxXdr });
    if (!sent.hash) throw new Error("The network did not return a transaction hash");
    setState("submitted", `Submitted ${sent.hash}.`);
    const confirmed = await waitForTransaction(sent.hash);
    if (confirmed.status === "NOT_FOUND") {
      setState("unconfirmed", `Unconfirmed. Check ${sent.hash} before submitting again.`);
      showResult("refused", "Unconfirmed", "The take is not confirmed. Check the hash before submitting again.", sent.hash);
      return;
    }
    const outcome = await fetch("/result", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hash: sent.hash,
        trader: address,
        sellXlm: stroops(document.getElementById("sell-xlm").value),
        minUsdc: stroops(document.getElementById("min-usdc").value),
      }),
    }).then((res) => res.json());
    if (confirmed.status === "SUCCESS") {
      const bought = outcome.bought ? fromStroops(outcome.bought) : null;
      setState("filled", "Filled.");
      showResult(
        "filled",
        "Filled",
        bought ? `USDC received ${bought}.` : "The signed XLM amount filled.",
        sent.hash,
      );
      return;
    }
    const named = outcome.orderId
      ? outcome.reason === "unbacked"
        ? ` Order ${outcome.orderId} cannot pay.`
        : ` Order ${outcome.orderId} was refused.`
      : "";
    setState("refused-on-chain", "Refused on chain.");
    showResult("refused", "Refused", `The take refused.${named} Balances did not change.`, sent.hash);
  } catch (error) {
    setState("request-failed", error.message);
  }
});

loadHealth().catch((error) => setState("request-failed", error.message));
