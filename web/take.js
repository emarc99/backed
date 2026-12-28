const site = window.backedSite;
const $ = (id) => document.getElementById(id);
const STATE_LABELS = { idle: "Draft", quoting: "Quoting", "live-quote": "Live quote", "link-ready": "Link ready", "preview-refused": "Cannot pay", filled: "Paid", "request-failed": "Check the form" };
let maxEdited = false;
let quoteTimer = 0;
let quoteSeq = 0;
let lastPreview = null;
const PREVIEW_CACHE_MS = 30_000;

function previewKey(req) {
  return JSON.stringify([req.merchant, req.invoiceId, req.usdc, req.payer ?? "", req.maxXlm ?? ""]);
}

const mode = () => (document.querySelector("input[name=mode]:checked").value === "request" ? "request" : "pay");

function setState(state, detail) {
  $("status").dataset.state = state;
  $("status").textContent = state === "idle" ? "" : (STATE_LABELS[state] ?? state);
  $("detail").textContent = detail ?? "";
  $("ticket").dataset.state = state;
  $("ticket-state").textContent = STATE_LABELS[state] ?? state;
}

function syncTicket() {
  const request = mode() === "request";
  $("ticket-amount").textContent = $(request ? "request-amount" : "amount").value || "—";
  $("ticket-max").textContent = $("max-xlm").value || "—";
  $("ticket-arrow").textContent = request ? "to your account, exactly" : "costs at most";
  $("ticket-cost").hidden = request;
  $("ticket-expect").hidden = request;
  $("ticket-note").textContent = request
    ? "Your customer pays in XLM at the live AXIS rate."
    : "Unused XLM is refunded in the same transaction.";
}

function randomInvoiceId() {
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `INV-${[...bytes].map((byte) => alphabet[byte % alphabet.length]).join("")}`;
}

function payRequest() {
  return {
    merchant: $("to").value.trim(),
    invoiceId: $("invoice").value.trim(),
    usdc: site.toStroops($("amount").value),
    payer: site.storedAddress() ?? undefined,
    maxXlm: maxEdited && $("max-xlm").value ? site.toStroops($("max-xlm").value) : undefined,
  };
}

async function refreshQuote() {
  const seq = ++quoteSeq;
  if (mode() === "request") return refreshLink();
  if (!$("to").value.trim() || !$("invoice").value.trim()) {
    $("quote-line").textContent = "Enter the merchant address and invoice ID, or open a pay link.";
    $("ticket-quote").textContent = "—";
    return setState("idle");
  }
  let request;
  try {
    request = payRequest();
  } catch (error) {
    return setState("request-failed", error.message);
  }
  $("quote-line").textContent = "Reading AXIS.";
  setState("quoting");
  const body = await site.api("/preview", request).catch(() => ({ reason: "server-error" }));
  if (seq !== quoteSeq) return;
  if (body.reason === "already-paid") {
    lastPreview = null;
    $("quote-line").textContent = "";
    $("ticket-quote").textContent = "—";
    setState("filled", "This invoice is already paid.");
    const link = document.createElement("a");
    link.href = `/receipt?${new URLSearchParams({ merchant: request.merchant, invoice: request.invoiceId })}`;
    link.textContent = " See the receipt.";
    $("detail").append(link);
    return;
  }
  if (!body.ok) {
    lastPreview = null;
    $("quote-line").textContent = "";
    $("ticket-quote").textContent = "—";
    return setState("preview-refused", site.reasonText(body));
  }
  $("quote-line").textContent = `About ${site.fromStroops(body.quotedXlm)} XLM on AXIS right now.`;
  $("ticket-quote").textContent = `${site.fromStroops(body.quotedXlm)} XLM`;
  if (!maxEdited) $("max-xlm").value = site.fromStroops(body.maxXlm);
  const resolvedReq = { ...request, maxXlm: $("max-xlm").value ? site.toStroops($("max-xlm").value) : body.maxXlm };
  lastPreview = { key: previewKey(resolvedReq), body, at: Date.now() };
  syncTicket();
  setState("live-quote", "Check the orders to see who would fill this payment.");
}

async function refreshLink() {
  const merchant = $("merchant").value.trim();
  const invoice = $("request-invoice").value.trim();
  const amount = $("request-amount").value.trim();
  $("link-box").hidden = true;
  $("quote-line").textContent = "";
  if (!merchant || !invoice || !amount) return setState("idle", "Enter your address, an amount and an invoice ID.");
  try {
    site.toStroops(amount);
  } catch (error) {
    return setState("request-failed", error.message);
  }
  if (!/^[GC][A-Z2-7]{55}$/.test(merchant)) return setState("request-failed", "That is not a Stellar address.");
  const seq = quoteSeq;
  const status = await site.api(`/invoice?${new URLSearchParams({ merchant, invoice })}`).catch(() => null);
  if (seq !== quoteSeq) return;
  if (status && !status.ok) return setState("request-failed", site.reasonText(status));
  const link = `${location.origin}/pay?${new URLSearchParams({ to: merchant, amount, invoice })}`;
  $("pay-link").value = link;
  $("open-link").href = link;
  // The amount lets the receipt page flag an underpayment.
  $("receipt-link").href = `/receipt?${new URLSearchParams({ merchant, invoice, amount })}`;
  $("link-box").hidden = false;
  if (status?.paid) return setState("filled", "This invoice ID is already paid. Use a new one.");
  if (status?.canReceive === false) return setState("preview-refused", site.reasonText({ reason: "merchant-cannot-receive" }));
  setState("link-ready", "Send this link to your customer.");
}

function scheduleQuote() {
  quoteSeq += 1; // a reply still in flight is for the old inputs: drop it
  lastPreview = null;
  syncTicket();
  clearTimeout(quoteTimer);
  quoteTimer = setTimeout(refreshQuote, 500);
}

function syncMode() {
  const request = mode() === "request";
  $("pay-fields").hidden = request;
  $("request-fields").hidden = !request;
  $("preview-btn").hidden = request;
  $("page-kicker").textContent = request ? "Merchant · Ask to be paid" : "01 · Set the payment";
  $("page-title").innerHTML = request ? "Request USDC, <em>share one link.</em>" : "Pay an invoice, <em>spend XLM.</em>";
  $("page-lede").textContent = request
    ? "Your customer pays with XLM. You receive exactly this amount of USDC, and an invoice ID can only be paid once. Your account needs a USDC trustline."
    : "The merchant receives exactly the USDC on the invoice. You sign for at most the maximum XLM, and the rest comes back in the same transaction.";
  if (request) {
    if (!$("request-invoice").value) $("request-invoice").value = randomInvoiceId();
    if (!$("merchant").value) $("merchant").value = site.storedAddress() ?? "";
  }
}

const params = new URLSearchParams(location.search);
if (params.get("to")) $("to").value = params.get("to");
if (params.get("invoice")) $("invoice").value = params.get("invoice");
if (params.get("amount")) $("amount").value = params.get("amount");
if (params.has("request")) document.querySelector("input[value=request]").checked = true;

for (const input of document.querySelectorAll("input[name=mode]")) {
  input.addEventListener("change", () => {
    syncMode();
    scheduleQuote();
  });
}
for (const id of ["to", "invoice", "amount", "merchant", "request-amount", "request-invoice"]) {
  $(id).addEventListener("input", () => {
    if (id === "amount") maxEdited = false;
    scheduleQuote();
  });
}
$("max-xlm").addEventListener("input", () => {
  maxEdited = true;
  scheduleQuote();
});

$("copy-link").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("pay-link").value);
  $("copy-link").textContent = "Copied";
  setTimeout(() => ($("copy-link").textContent = "Copy"), 1500);
});

window.addEventListener("backed-wallet", () => {
  if (mode() === "request" && !$("merchant").value) $("merchant").value = site.storedAddress() ?? "";
  if (mode() === "request") scheduleQuote();
});
window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

$("pay-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (mode() !== "pay" || $("preview-btn").disabled) return;
  let request;
  try {
    request = payRequest();
    request.maxXlm = $("max-xlm").value ? site.toStroops($("max-xlm").value) : undefined;
  } catch (error) {
    return setState("request-failed", error.message);
  }
  $("preview-btn").disabled = true;
  const cached =
    lastPreview &&
    lastPreview.key === previewKey(request) &&
    Date.now() - lastPreview.at < PREVIEW_CACHE_MS
      ? lastPreview.body
      : null;
  let body = cached;
  if (!body) {
    setState("quoting", "Simulating the payment on AXIS.");
    body = await site.api("/preview", request).catch(() => ({ ok: false, reason: "server-error" }));
  }
  sessionStorage.setItem(
    "backed.preview",
    JSON.stringify({
      merchant: request.merchant,
      invoiceId: request.invoiceId,
      usdc: request.usdc,
      maxXlm: body.maxXlm ?? request.maxXlm,
      body,
    }),
  );
  location.href = "/makers";
});

syncMode();
syncTicket();
refreshQuote();
