const site = window.backedSite;
const $ = (id) => document.getElementById(id);
const STATE_LABELS = {
  "preview-ready": "Ready to sign",
  "preview-refused": "Cannot pay",
  quoting: "Checking",
  "waiting-freighter": "Waiting for Freighter",
  submitted: "Submitted",
  "request-failed": "Request failed",
};
const STATUS_TEXT = { fills: "Fills", skipped: "Skipped: maker cannot pay", spare: "Spare, not used" };
const PREPARED_TTL_MS = 60_000;

function setState(state, detail) {
  $("status").dataset.state = state;
  $("status").textContent = STATE_LABELS[state] ?? state;
  $("detail").textContent = detail ?? "";
  $("ticket").dataset.state = state;
  $("ticket-state").textContent = STATE_LABELS[state] ?? state;
}

function renderOrders(orders) {
  const rows = $("order-rows");
  rows.replaceChildren();
  for (const order of orders) {
    const row = document.createElement("tr");
    const cells = [
      ["Order", order.id],
      ["Maker", order.maker ? site.shortAddress(order.maker) : "gone"],
      ["USDC filled", order.usdc ? site.fromStroops(order.usdc) : "—"],
      ["Status", STATUS_TEXT[order.status] ?? order.status],
    ];
    for (const [label, value] of cells) {
      const cell = document.createElement("td");
      cell.dataset.label = label;
      cell.textContent = value;
      row.append(cell);
    }
    row.lastElementChild.dataset.status = order.status;
    rows.append(row);
  }
  $("makers-orders").hidden = orders.length === 0;
}

const stored = sessionStorage.getItem("backed.preview");
if (!stored) {
  $("makers-empty").hidden = false;
} else {
  const payment = JSON.parse(stored);
  const body = payment.body;
  const signBtn = $("sign-btn");
  const refreshBtn = $("refresh-orders");
  let prepared = null;
  let preparing = 0;
  let submitting = false;

  $("makers-stage").hidden = false;
  $("ticket-amount").textContent = site.fromStroops(payment.usdc);
  $("ticket-max").textContent = payment.maxXlm ? site.fromStroops(payment.maxXlm) : "—";
  $("pay-to").textContent = payment.merchant;
  $("pay-invoice").textContent = payment.invoiceId;
  $("change-amounts").href = `/pay?${new URLSearchParams({
    to: payment.merchant,
    amount: site.fromStroops(payment.usdc),
    invoice: payment.invoiceId,
  })}`;
  renderOrders(body.orders ?? []);

  function refuse(reason) {
    prepared = null;
    signBtn.textContent = "Sign and pay";
    signBtn.disabled = true;
    $("preview").dataset.kind = "refused";
    $("makers-title").textContent = "This payment cannot go through";
    setState("preview-refused", site.reasonText(reason));
    $("ticket-note").textContent = "Nothing was signed and nothing moved.";
  }

  function showSpend(xlm) {
    if (xlm) $("ticket-spend").textContent = `${site.fromStroops(xlm)} XLM`;
  }

  // A new order list always needs fresh review. Do not raise the displayed cap.
  refreshBtn.addEventListener("click", async () => {
    if (submitting) return;
    ++preparing;
    prepared = null;
    refreshBtn.disabled = signBtn.disabled = true;
    setState("quoting", "Checking fresh orders within the same maximum XLM.");
    const fresh = await site.api("/preview", {
      merchant: payment.merchant,
      invoiceId: payment.invoiceId,
      usdc: payment.usdc,
      maxXlm: payment.maxXlm,
      payer: site.storedAddress() || undefined,
    }).catch(() => ({ ok: false, reason: "server-error" }));
    if (!fresh.ok) {
      refreshBtn.disabled = false;
      renderOrders(fresh.orders ?? []);
      $("ticket-spend").textContent = "—";
      return refuse(fresh);
    }
    sessionStorage.setItem("backed.preview", JSON.stringify({ ...payment, body: fresh }));
    location.reload();
  });

  /** Simulate as the connected wallet, on exactly these orders, and keep the transaction to sign. */
  async function prepare() {
    const payer = site.storedAddress();
    if (!payer || submitting || refreshBtn.disabled) return null;
    const request = ++preparing;
    prepared = null;
    signBtn.textContent = "Sign and pay";
    signBtn.disabled = true;
    setState("quoting", "Simulating the payment from your account.");
    const result = await site
      .api("/prepare", {
        payer,
        merchant: payment.merchant,
        invoiceId: payment.invoiceId,
        usdc: payment.usdc,
        maxXlm: payment.maxXlm,
        orderIds: body.orderIds,
      })
      .catch(() => ({ ok: false, reason: "server-error" }));
    if (request !== preparing || payer !== site.storedAddress()) return null;
    if (!result.ok) {
      refuse(result);
      return null;
    }
    prepared = { ...result, payer, at: Date.now() };
    renderOrders(
      body.orderIds.map((id) => {
        const fill = result.fills.find((item) => item.id === id);
        const known = body.orders.find((order) => order.id === id);
        if (fill) return { id, maker: fill.maker, usdc: fill.usdc, status: "fills" };
        return { id, maker: known?.maker, usdc: null, status: result.skipped.includes(id) ? "skipped" : "spare" };
      }),
    );
    showSpend(result.xlmSpent);
    const skipped = result.skipped.length;
    setState("preview-ready", skipped ? `AXIS skips ${skipped} order(s) and fills from the rest.` : "AXIS can fill the exact amount.");
    $("ticket-note").textContent = "Sign one XLM transfer of at most the maximum.";
    signBtn.disabled = false;
    return prepared;
  }

  if (!body.ok) {
    refuse(body);
  } else {
    showSpend(body.xlmSpent);
    if (site.storedAddress()) {
      prepare();
    } else {
      signBtn.textContent = "Connect Freighter to pay";
      signBtn.disabled = false;
      setState("preview-ready", "Simulated from a test account. Connect Freighter to pay, or see How it works for contract wallets.");
    }
    window.addEventListener("backed-wallet", () => {
      if (prepared?.payer !== site.storedAddress() && site.storedAddress()) prepare();
    });
  }
  window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

  async function rpc(method, params) {
    // Ledger polling must not depend on the AXIS quote API staying online.
    const res = await fetch("https://soroban-testnet.stellar.org", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const reply = await res.json();
    if (reply.error) throw new Error(reply.error.message ?? "RPC request failed");
    return reply.result;
  }

  async function waitFor(hash) {
    const until = Date.now() + 65000;
    while (Date.now() < until) {
      const result = await rpc("getTransaction", { hash });
      if (result.status !== "NOT_FOUND") return result.status;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return "NOT_FOUND";
  }

  signBtn.addEventListener("click", async () => {
    if (!site.storedAddress()) {
      signBtn.disabled = true;
      const connected = await site.connectWallet().catch(() => null);
      if (!connected) {
        signBtn.textContent = "Connect Freighter to pay";
        signBtn.disabled = false;
      }
      return;
    }
    if (!prepared || prepared.payer !== site.storedAddress() || Date.now() - prepared.at > PREPARED_TTL_MS) {
      if (await prepare()) $("detail").textContent = "Refreshed. Check the orders, then sign.";
      return;
    }
    const payer = site.storedAddress();
    refreshBtn.disabled = signBtn.disabled = submitting = true;
    let attempted = false;
    setState("waiting-freighter", "Sign the payment in Freighter.");
    try {
      const signed = await window.freighterApi.signTransaction(prepared.xdr, {
        networkPassphrase: prepared.networkPassphrase,
        address: payer,
      });
      if (signed.error || !signed.signedTxXdr) {
        setState("request-failed", String(signed.error?.message ?? signed.error ?? "Freighter did not sign."));
        return;
      }
      attempted = true;
      const sent = await rpc("sendTransaction", { transaction: signed.signedTxXdr });
      if (!["PENDING", "DUPLICATE"].includes(sent.status)) {
        attempted = false;
        prepared = null;
        throw new Error("The network declined the transaction. Refresh orders and review again.");
      }
      setState("submitted", "Waiting for the ledger.");
      const status = await waitFor(sent.hash).catch(() => "NOT_FOUND");
      const outcome = status === "NOT_FOUND" ? null : await site.api("/result", { hash: sent.hash }).catch(() => null);
      sessionStorage.setItem(
        "backed.receipt",
        JSON.stringify({
          status,
          hash: sent.hash,
          merchant: payment.merchant,
          invoiceId: payment.invoiceId,
          usdc: payment.usdc,
          payer,
          outcome,
        }),
      );
      sessionStorage.removeItem("backed.preview");
      location.href = "/receipt";
    } catch (error) {
      if (attempted) {
        sessionStorage.removeItem("backed.preview");
        location.href = `/receipt?${new URLSearchParams({ merchant: payment.merchant, invoice: payment.invoiceId })}`;
        return;
      }
      setState("request-failed", error.message);
    } finally {
      if (!attempted) refreshBtn.disabled = signBtn.disabled = submitting = false;
    }
  });
}
