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

function setState(state, detail) {
  statusEl.dataset.state = state;
  statusEl.textContent = labels[state] ?? state;
  detailEl.textContent = detail ?? "";
  document.getElementById("ticket").dataset.state = state;
  document.getElementById("ticket-state").textContent = labels[state] ?? state;
  document.getElementById("ticket-note").textContent = detail || "Preview the orders, then read the makers.";
}

function syncTicketAmounts() {
  document.getElementById("ticket-sell").textContent = document.getElementById("sell-xlm").value || "—";
  document.getElementById("ticket-min").textContent = document.getElementById("min-usdc").value || "—";
  document.getElementById("ticket-expect").textContent = "—";
}

document.getElementById("sell-xlm").addEventListener("input", syncTicketAmounts);
document.getElementById("min-usdc").addEventListener("input", syncTicketAmounts);
window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

document.getElementById("take-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setState("quoting", "Reading the AXIS quote and each maker balance.");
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
    sessionStorage.setItem("backed.preview", JSON.stringify({
      sellXlm,
      minUsdc,
      sellText: document.getElementById("sell-xlm").value,
      minText: document.getElementById("min-usdc").value,
      body,
    }));
    location.href = "/makers";
  } catch (error) {
    setState("request-failed", error.message);
  }
});
