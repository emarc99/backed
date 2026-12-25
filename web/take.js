const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");
const signBtn = document.getElementById("sign-btn");
const makersLink = document.getElementById("makers-link");

const labels = {
  idle: "Idle",
  quoting: "Quoting",
  "preview-ready": "Preview ready",
  "preview-refused": "Preview refused",
  "waiting-freighter": "Waiting for Freighter",
  submitted: "Submitted",
  "request-failed": "Request failed",
};

const refusalCopy = {
  "invalid-amount": "Enter a sell amount and a minimum above zero.",
  "empty-orders": "The quote listed no orders.",
  "duplicate-order": "The quote repeated an order.",
  "too-many-orders": "The quote listed more orders than one take can use.",
  missing: "is no longer on the book.",
  "wrong-pair": "is not a USDC/XLM order.",
  "worse-price": "is worse than this minimum.",
  unbacked: "cannot pay.",
  "cannot-fill": "cannot fill the rest of this take.",
  "below-minimum": "The book cannot meet this minimum.",
  "remainder-left": "XLM would be left unsold.",
  "quote-failed": "The AXIS quote failed.",
  "request-failed": "The preview request failed.",
  "simulation-failed": "The take could not be prepared.",
};

let preview = null;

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

function refusalText(body) {
  const copy = refusalCopy[body.reason] ?? "The take was refused.";
  if (body.orderId && !copy.startsWith("The ") && !copy.startsWith("Enter ") && !copy.startsWith("XLM ")) {
    return `Order ${body.orderId} ${copy}`;
  }
  return body.detail ? `${copy} ${body.detail}` : copy;
}

function setState(state, detail) {
  statusEl.dataset.state = state;
  statusEl.textContent = labels[state] ?? state;
  detailEl.textContent = detail ?? "";
  document.getElementById("ticket").dataset.state = state;
  document.getElementById("ticket-state").textContent = labels[state] ?? state;
  document.getElementById("ticket-note").textContent = detail || "Preview the orders, then sign the take.";
}

function refreshSign() {
  const ready = Boolean(preview?.body?.ok && window.backedSite.storedAddress());
  signBtn.disabled = !ready;
  if (!preview?.body?.ok) return;
  setState(
    "preview-ready",
    ready
      ? "The makers can fill this take. Sign to submit it."
      : "The makers can fill this take. Connect Freighter on testnet, then sign.",
  );
}

function syncTicketAmounts() {
  document.getElementById("ticket-sell").textContent = document.getElementById("sell-xlm").value || "—";
  document.getElementById("ticket-min").textContent = document.getElementById("min-usdc").value || "—";
  document.getElementById("ticket-expect").textContent = "—";
  preview = null;
  signBtn.disabled = true;
  makersLink.hidden = true;
}

function showPreview(record) {
  preview = record;
  makersLink.hidden = false;
  if (!record.body.ok) {
    document.getElementById("ticket-expect").textContent = "—";
    const requestFailed = record.body.reason === "quote-failed" || record.body.reason === "request-failed";
    setState(requestFailed ? "request-failed" : "preview-refused", refusalText(record.body));
    signBtn.disabled = true;
    return;
  }
  document.getElementById("ticket-expect").textContent = fromStroops(record.body.expectedUsdc);
  setState("preview-ready", "The makers can fill this take.");
  refreshSign();
}

document.getElementById("sell-xlm").addEventListener("input", syncTicketAmounts);
document.getElementById("min-usdc").addEventListener("input", syncTicketAmounts);
window.addEventListener("backed-wallet", refreshSign);
window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

document.getElementById("take-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setState("quoting", "Reading the AXIS quote and each maker balance.");
  signBtn.disabled = true;
  try {
    const sellXlm = stroops(document.getElementById("sell-xlm").value);
    const minUsdc = stroops(document.getElementById("min-usdc").value);
    const body = await fetch("/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trader: window.backedSite.storedAddress(),
        sellXlm,
        minUsdc,
      }),
    }).then(async (res) => {
      const payload = await res.json();
      if (!res.ok && payload.reason === "request-failed") throw new Error(payload.detail ?? "The preview request failed.");
      return payload;
    });
    const record = {
      sellXlm,
      minUsdc,
      sellText: document.getElementById("sell-xlm").value,
      minText: document.getElementById("min-usdc").value,
      body,
    };
    sessionStorage.setItem("backed.preview", JSON.stringify(record));
    showPreview(record);
  } catch (error) {
    setState("request-failed", error.message);
  }
});

async function rpc(method, params) {
  const health = window.backedHealth ?? {};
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

function saveReceipt(receipt) {
  sessionStorage.setItem("backed.receipt", JSON.stringify(receipt));
  location.href = "/receipt";
}

signBtn.addEventListener("click", async () => {
  const address = window.backedSite.storedAddress() || await window.backedSite.restoreWallet();
  if (!address) {
    setState("request-failed", "Connect Freighter and switch it to testnet.");
    return;
  }
  if (!preview?.body?.ok) {
    setState("request-failed", "Preview the makers before signing.");
    return;
  }
  setState("waiting-freighter", "Preparing the unsigned take.");
  signBtn.disabled = true;
  try {
    const prepared = await fetch("/prepare", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trader: address, sellXlm: preview.sellXlm, minUsdc: preview.minUsdc }),
    }).then((res) => res.json());
    if (!prepared.ok) {
      preview.body = prepared;
      sessionStorage.setItem("backed.preview", JSON.stringify(preview));
      showPreview(preview);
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
      refreshSign();
      return;
    }
    const sent = await rpc("sendTransaction", { transaction: signed.signedTxXdr });
    if (!sent.hash) throw new Error("The network did not return a transaction hash");
    setState("submitted", `Submitted ${sent.hash}.`);
    const confirmed = await waitForTransaction(sent.hash);
    if (confirmed.status === "NOT_FOUND") {
      saveReceipt({
        kind: "unconfirmed",
        title: "Unconfirmed",
        body: "The take is not confirmed. Check the hash before submitting again.",
        hash: sent.hash,
        sold: preview.sellText,
        min: preview.minText,
        trader: address,
      });
      return;
    }
    const outcome = await fetch("/result", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hash: sent.hash,
        trader: address,
        sellXlm: preview.sellXlm,
        minUsdc: preview.minUsdc,
      }),
    }).then((res) => res.json());
    if (confirmed.status === "SUCCESS") {
      const bought = outcome.bought ? fromStroops(outcome.bought) : null;
      saveReceipt({
        kind: "filled",
        title: "Filled",
        body: bought ? `USDC received ${bought}.` : "The signed XLM amount filled.",
        hash: sent.hash,
        sold: preview.sellText,
        min: preview.minText,
        trader: address,
      });
      return;
    }
    const named = outcome.orderId
      ? outcome.reason === "unbacked"
        ? ` Order ${outcome.orderId} cannot pay.`
        : ` Order ${outcome.orderId} was refused.`
      : "";
    saveReceipt({
      kind: "refused",
      title: "Refused",
      body: `The take refused.${named} Balances did not change.`,
      hash: sent.hash,
      sold: preview.sellText,
      min: preview.minText,
      trader: address,
    });
  } catch (error) {
    setState("request-failed", error.message);
    refreshSign();
  }
});
