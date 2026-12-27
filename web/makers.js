const labels = {
  "preview-ready": "Preview ready",
  "preview-refused": "Preview refused",
  "waiting-freighter": "Waiting for Freighter",
  submitted: "Submitted",
  "request-failed": "Request failed",
};

const refusalCopy = {
  "invalid-amount": "Enter amounts above zero.",
  "empty-orders": "The quote listed no orders.",
  "duplicate-order": "The quote repeated an order.",
  expired: "has expired.",
  "too-many-orders": "The quote listed more orders than one take can use.",
  missing: "is no longer on the book.",
  "wrong-pair": "is not a USDC/XLM order.",
  "worse-price": "pays less than this limit.",
  unbacked: "cannot pay.",
  "cannot-fill": "cannot fill the rest of this take.",
  "below-minimum": "The book cannot meet this limit.",
  "remainder-left": "XLM would be left unsold.",
  "quote-failed": "The AXIS quote failed.",
  "request-failed": "The preview request failed.",
  "simulation-failed": "The take could not be prepared.",
};

function fromStroops(value) {
  const amount = BigInt(value);
  const whole = amount / 10_000_000n;
  const frac = (amount % 10_000_000n).toString().padStart(7, "0");
  return `${whole}.${frac}`;
}

function refusalText(body) {
  const copy = refusalCopy[body.reason] ?? "The take was refused.";
  if (body.orderId && !copy.startsWith("The ") && !copy.startsWith("Enter ") && !copy.startsWith("XLM ")) {
    return `This order ${copy}`;
  }
  return body.detail ? `${copy} ${body.detail}` : copy;
}

function setState(state, detail, orderId) {
  document.getElementById("status").dataset.state = state;
  document.getElementById("status").textContent = labels[state] ?? state;
  document.getElementById("detail").textContent = detail ?? "";
  const orderEl = document.getElementById("detail-order");
  orderEl.hidden = !orderId;
  orderEl.textContent = orderId ? `Order ${orderId}` : "";
  document.getElementById("ticket").dataset.state = state;
  document.getElementById("ticket-state").textContent = labels[state] ?? state;
  document.getElementById("ticket-note").textContent = detail || "Connect Freighter on testnet, then sign.";
}

const stored = sessionStorage.getItem("backed.preview");
if (!stored) {
  document.getElementById("makers-empty").hidden = false;
} else {
  const preview = JSON.parse(stored);
  const invoice = preview.mode === "invoice";
  document.getElementById("makers-stage").hidden = false;
  document.getElementById("ticket-sell").textContent = preview.sellText;
  document.getElementById("ticket-min").textContent = preview.minText;
  document.getElementById("ticket-sell-unit").textContent = invoice ? "USDC" : "XLM";
  document.getElementById("ticket-arrow").textContent = invoice ? "costs at most" : "sells for at least";
  document.getElementById("ticket-min-unit").textContent = invoice ? "XLM" : "USDC";
  document.getElementById("ticket-expect-label").textContent = invoice ? "Expected XLM" : "Expected USDC";

  const signBtn = document.getElementById("sign-btn");
  const rowsEl = document.getElementById("order-rows");

  function refreshSign() {
    signBtn.disabled = !(preview.body.ok && window.backedSite.storedAddress());
  }

  if (!preview.body.ok) {
    document.getElementById("makers-orders").hidden = true;
    document.getElementById("makers-title").textContent = "This take cannot fill";
    document.getElementById("ticket-expect").textContent = "—";
    const requestFailed = preview.body.reason === "quote-failed" || preview.body.reason === "request-failed";
    const refused = requestFailed ? "request-failed" : "preview-refused";
    setState(refused, refusalText(preview.body), preview.body.orderId);
    document.getElementById("preview").dataset.kind = "refused";
    document.getElementById("change-amounts").classList.remove("ghost");
    document.getElementById("ticket-note").textContent = "Change the amounts, then preview again.";
    signBtn.hidden = true;
  } else {
    for (const order of preview.body.orders) {
      const row = document.createElement("tr");
      for (const value of [order.id, fromStroops(order.amount), fromStroops(order.bought)]) {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      }
      rowsEl.append(row);
    }
    document.getElementById("makers-orders").hidden = false;
    const expected = invoice ? preview.body.expectedXlm : preview.body.expectedUsdc;
    document.getElementById("ticket-expect").textContent = fromStroops(expected);
    const evicted = preview.body.evicted ?? [];
    const detail = evicted.length
      ? `Dropped ${evicted.length} listed order${evicted.length === 1 ? "" : "s"} that could not pay. The remaining makers can fill this take.`
      : "The makers can fill this take.";
    setState("preview-ready", detail);
    if (evicted.length) {
      const evictedEl = document.getElementById("evicted-orders");
      evictedEl.hidden = false;
      evictedEl.textContent = `Evicted: ${evicted.join(", ")}`;
    }
    refreshSign();
  }

  window.addEventListener("backed-wallet", refreshSign);
  window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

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

  function note(state, detail, hash) {
    setState(state, detail);
    window.backedSite.showToast(state, detail, hash);
  }

  function prepareBody(address) {
    if (invoice) {
      return { trader: address, mode: "invoice", exactUsdc: preview.exactUsdc, maxXlm: preview.maxXlm };
    }
    return { trader: address, mode: "sell", sellXlm: preview.sellXlm, minUsdc: preview.minUsdc };
  }

  signBtn.addEventListener("click", async () => {
    const address = window.backedSite.storedAddress() || await window.backedSite.restoreWallet();
    if (!address || !preview.body.ok) {
      note("request-failed", "Connect Freighter and switch it to testnet.");
      return;
    }
    signBtn.disabled = true;
    note("waiting-freighter", "Preparing the take.");
    try {
      const prepared = await fetch("/prepare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(prepareBody(address)),
      }).then((res) => res.json());
      if (!prepared.ok) {
        preview.body = prepared;
        sessionStorage.setItem("backed.preview", JSON.stringify(preview));
        location.reload();
        return;
      }
      note("waiting-freighter", "Sign the take in Freighter.");
      const signed = await window.freighterApi.signTransaction(prepared.xdr, {
        networkPassphrase: prepared.networkPassphrase,
        address,
      });
      if (signed.error || !signed.signedTxXdr) {
        const message = signed.error?.message || signed.error || "Freighter did not sign the take.";
        note("request-failed", String(message));
        refreshSign();
        return;
      }
      const sent = await rpc("sendTransaction", { transaction: signed.signedTxXdr });
      if (!sent.hash) throw new Error("The network did not return a transaction hash");
      note("submitted", "Submitted. Waiting for the chain.", sent.hash);
      const confirmed = await waitForTransaction(sent.hash);
      if (confirmed.status === "NOT_FOUND") {
        saveReceipt({
          kind: "unconfirmed",
          mode: preview.mode,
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
        body: JSON.stringify({ hash: sent.hash }),
      }).then((res) => res.json());
      if (confirmed.status === "SUCCESS") {
        const bought = outcome.bought ? fromStroops(outcome.bought) : null;
        const sold = outcome.sold ? fromStroops(outcome.sold) : null;
        saveReceipt({
          kind: "filled",
          mode: preview.mode,
          title: "Filled",
          body: invoice
            ? (sold ? `USDC paid. XLM spent ${sold}.` : "The exact USDC invoice filled.")
            : (bought ? `USDC received ${bought}.` : "The signed XLM amount filled."),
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
        mode: preview.mode,
        title: "Refused",
        body: `The take refused.${named} Balances did not change.`,
        hash: sent.hash,
        sold: preview.sellText,
        min: preview.minText,
        trader: address,
      });
    } catch (error) {
      note("request-failed", error.message);
      refreshSign();
    }
  });
}
