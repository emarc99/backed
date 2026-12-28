const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");
const quoteLine = document.getElementById("quote-line");
const previewBtn = document.getElementById("preview-btn");
const PRECISION = 10n ** 18n;

const labels = {
  idle: "Idle",
  quoting: "Quoting",
  "live-quote": "Live quote",
  "request-failed": "Request failed",
};

let minEdited = false;
let maxEdited = false;
let quoteTimer = 0;
let quoteSeq = 0;

function stroops(value) {
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) throw new Error("Enter an amount with at most 7 decimal places");
  const [whole, frac = ""] = text.split(".");
  return (BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7))).toString();
}

function fromStroops(value) {
  const amount = BigInt(value);
  const whole = amount / 10_000_000n;
  const frac = (amount % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function mode() {
  return document.querySelector("input[name=mode]:checked")?.value === "invoice" ? "invoice" : "sell";
}

function setState(state, detail) {
  statusEl.dataset.state = state;
  statusEl.textContent = labels[state] ?? state;
  detailEl.textContent = detail ?? "";
  document.getElementById("ticket").dataset.state = state;
  document.getElementById("ticket-state").textContent = labels[state] ?? state;
  document.getElementById("ticket-note").textContent = detail || "Preview the orders, then read the makers.";
}

function syncTicketNumbers() {
  const invoice = mode() === "invoice";
  document.getElementById("ticket-sell").textContent = invoice
    ? document.getElementById("exact-usdc").value || "—"
    : document.getElementById("sell-xlm").value || "—";
  document.getElementById("ticket-sell-unit").textContent = invoice ? "USDC" : "XLM";
  document.getElementById("ticket-arrow").textContent = invoice ? "costs at most" : "sells for at least";
  document.getElementById("ticket-min").textContent = invoice
    ? document.getElementById("max-xlm").value || "—"
    : document.getElementById("min-usdc").value || "—";
  document.getElementById("ticket-min-unit").textContent = invoice ? "XLM" : "USDC";
  document.getElementById("ticket-expect-label").textContent = invoice ? "Expected XLM" : "Expected USDC";
}

function syncMode() {
  const invoice = mode() === "invoice";
  document.getElementById("sell-fields").hidden = invoice;
  document.getElementById("invoice-fields").hidden = !invoice;
  document.getElementById("take-heading").innerHTML = invoice
    ? "How much USDC, <em>and the most XLM?</em>"
    : "How much XLM, <em>and the least USDC?</em>";
  syncTicketNumbers();
}

function limitPrice(sellXlm, minUsdc) {
  const price = (minUsdc * PRECISION + sellXlm - 1n) / sellXlm;
  return price < 100n ? 100n : price;
}

function sellPasses(sellXlm, minUsdc, orders, expected) {
  if (expected < minUsdc) return false;
  const threshold = (PRECISION * PRECISION) / limitPrice(sellXlm, minUsdc);
  return orders.every((order) => BigInt(order.price) <= threshold);
}

function highestMin(sellXlm, orders, expected) {
  let low = 1n;
  let high = expected;
  let best = 0n;
  while (low <= high) {
    const mid = (low + high) / 2n;
    if (sellPasses(sellXlm, mid, orders, expected)) {
      best = mid;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  return best;
}

async function runPreview(body) {
  const res = await fetch("/preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      trader: window.backedSite.storedAddress(),
      ...body,
    }),
  });
  const payload = await res.json();
  if (!res.ok && payload.reason === "request-failed") {
    throw new Error(payload.detail ?? "The preview request failed.");
  }
  return payload;
}

async function refreshQuote() {
  const seq = ++quoteSeq;
  quoteLine.textContent = "Reading the live quote.";
  document.getElementById("ticket-expect").textContent = "…";
  try {
    if (mode() === "invoice") {
      const exactUsdc = stroops(document.getElementById("exact-usdc").value);
      const body = await runPreview({ mode: "invoice", exactUsdc, maxXlm: "1000000000000" });
      if (seq !== quoteSeq) return;
      if (!body.ok) {
        quoteLine.textContent = "The live book cannot fill this invoice yet.";
        document.getElementById("ticket-expect").textContent = "—";
        setState("idle", "Change the amount, or preview to see which order stopped it.");
        return;
      }
      const expected = fromStroops(body.expectedXlm);
      quoteLine.textContent = `Live quote: about ${expected} XLM.`;
      document.getElementById("ticket-expect").textContent = expected;
      const maxInput = document.getElementById("max-xlm");
      if (!maxEdited && BigInt(stroops(maxInput.value || "0")) < BigInt(body.expectedXlm)) {
        maxInput.value = expected;
        syncTicketNumbers();
      }
      setState("live-quote", "Live AXIS quote loaded. Preview to verify every maker.");
      return;
    }

    const sellXlm = stroops(document.getElementById("sell-xlm").value);
    const body = await runPreview({ mode: "sell", sellXlm, minUsdc: "1" });
    if (seq !== quoteSeq) return;
    if (!body.ok) {
      quoteLine.textContent = "The live book cannot fill this sell amount yet.";
      document.getElementById("ticket-expect").textContent = "—";
      setState("idle", "Change the amount, or preview to see which order stopped it.");
      return;
    }
    const expected = BigInt(body.expectedUsdc);
    const expectedText = fromStroops(expected);
    quoteLine.textContent = `Live quote: about ${expectedText} USDC.`;
    document.getElementById("ticket-expect").textContent = expectedText;
    const minInput = document.getElementById("min-usdc");
    if (!minEdited) {
      const current = BigInt(stroops(minInput.value || "0"));
      if (!sellPasses(BigInt(sellXlm), current, body.orders, expected)) {
        const best = highestMin(BigInt(sellXlm), body.orders, expected);
        if (best > 0n) {
          minInput.value = fromStroops(best);
          syncTicketNumbers();
        }
      }
    }
    setState("live-quote", "Live AXIS quote loaded. Preview to verify every maker.");
  } catch (error) {
    if (seq !== quoteSeq) return;
    quoteLine.textContent = error.message;
    document.getElementById("ticket-expect").textContent = "—";
  }
}

function scheduleQuote() {
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(() => {
    refreshQuote();
  }, 350);
}

for (const input of document.querySelectorAll("input[name=mode]")) {
  input.addEventListener("change", () => {
    syncMode();
    scheduleQuote();
  });
}

document.getElementById("sell-xlm").addEventListener("input", () => {
  syncTicketNumbers();
  scheduleQuote();
});
document.getElementById("exact-usdc").addEventListener("input", () => {
  syncTicketNumbers();
  scheduleQuote();
});
document.getElementById("min-usdc").addEventListener("input", () => {
  minEdited = true;
  syncTicketNumbers();
});
document.getElementById("max-xlm").addEventListener("input", () => {
  maxEdited = true;
  syncTicketNumbers();
});

window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));
syncMode();
refreshQuote();

document.getElementById("take-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (previewBtn.disabled) return;
  previewBtn.disabled = true;
  setState("quoting", "Reading the AXIS quote and each maker balance.");
  try {
    const invoice = mode() === "invoice";
    const body = invoice
      ? {
          mode: "invoice",
          exactUsdc: stroops(document.getElementById("exact-usdc").value),
          maxXlm: stroops(document.getElementById("max-xlm").value),
        }
      : {
          mode: "sell",
          sellXlm: stroops(document.getElementById("sell-xlm").value),
          minUsdc: stroops(document.getElementById("min-usdc").value),
        };
    const preview = await runPreview(body);
    sessionStorage.setItem("backed.preview", JSON.stringify({
      ...body,
      sellText: invoice ? document.getElementById("exact-usdc").value : document.getElementById("sell-xlm").value,
      minText: invoice ? document.getElementById("max-xlm").value : document.getElementById("min-usdc").value,
      body: preview,
    }));
    location.href = "/makers";
  } catch (error) {
    previewBtn.disabled = false;
    setState("request-failed", error.message);
  }
});
