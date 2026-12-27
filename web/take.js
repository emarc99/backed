const statusEl = document.getElementById("status");
const detailEl = document.getElementById("detail");

const labels = {
  idle: "Idle",
  quoting: "Quoting",
  "request-failed": "Request failed",
};

function stroops(value) {
  const text = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) throw new Error("Enter an amount with at most 7 decimal places");
  const [whole, frac = ""] = text.split(".");
  return (BigInt(whole) * 10_000_000n + BigInt((frac + "0000000").slice(0, 7))).toString();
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

function syncMode() {
  const invoice = mode() === "invoice";
  document.getElementById("sell-fields").hidden = invoice;
  document.getElementById("invoice-fields").hidden = !invoice;
  document.getElementById("take-heading").innerHTML = invoice
    ? "How much USDC, <em>and the most XLM?</em>"
    : "How much XLM, <em>and the least USDC?</em>";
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
  document.getElementById("ticket-expect").textContent = "—";
}

for (const input of document.querySelectorAll("input[name=mode], #sell-xlm, #min-usdc, #exact-usdc, #max-xlm")) {
  input.addEventListener("input", syncMode);
  input.addEventListener("change", syncMode);
}
window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));
syncMode();

document.getElementById("take-form").addEventListener("submit", async (event) => {
  event.preventDefault();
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
    const preview = await fetch("/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        trader: window.backedSite.storedAddress(),
        ...body,
      }),
    }).then(async (res) => {
      const payload = await res.json();
      if (!res.ok && payload.reason === "request-failed") throw new Error(payload.detail ?? "The preview request failed.");
      return payload;
    });
    sessionStorage.setItem("backed.preview", JSON.stringify({
      ...body,
      sellText: invoice ? document.getElementById("exact-usdc").value : document.getElementById("sell-xlm").value,
      minText: invoice ? document.getElementById("max-xlm").value : document.getElementById("min-usdc").value,
      body: preview,
    }));
    location.href = "/makers";
  } catch (error) {
    setState("request-failed", error.message);
  }
});
