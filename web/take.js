const site = window.backedSite;
const $ = (id) => document.getElementById(id);
const STATE_LABELS = {
  idle: "Draft",
  checking: "Checking invoice",
  quoting: "Quoting",
  "live-quote": "Live quote",
  "preview-refused": "Cannot pay",
  issuing: "Preparing invoice",
  signing: "Waiting for Freighter",
  submitted: "Submitted",
  unconfirmed: "Unconfirmed",
  "link-ready": "Link ready",
  filled: "Paid",
  "request-failed": "Request failed",
};
let maxEdited = false;
let quoteTimer = 0;
let quoteSeq = 0;
let lastPreview = null;
let issueHash = null;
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
    ? "Your signature fixes the USDC amount for this invoice ID. Your customer pays in XLM."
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
  lastPreview = null;
  $("quote-line").textContent = "";
  $("ticket-quote").textContent = "—";
  if (!$("to").value.trim() || !$("invoice").value.trim() || !$("amount").value.trim()) {
    $("quote-line").textContent = "Open an issued pay link or enter the merchant, invoice ID and USDC amount.";
    return setState("idle");
  }
  let request;
  try {
    request = payRequest();
  } catch (error) {
    return setState("request-failed", error.message);
  }
  setState("checking", "Checking the amount against the merchant’s invoice.");
  const status = await site.readInvoice(request.merchant, request.invoiceId);
  if (seq !== quoteSeq) return;
  const problem = site.invoiceProblem(status, request.usdc);
  if (problem) return setState("preview-refused", problem);
  if (status.paid) return showPaid(request);
  if (!status.canReceive) return setState("preview-refused", site.reasonText({ reason: "merchant-cannot-receive" }));

  setState("quoting", "Simulating the payment on AXIS.");
  const body = await site.api("/preview", request).catch(() => ({ reason: "server-error" }));
  if (seq !== quoteSeq) return;
  if (!body.ok) return setState("preview-refused", site.reasonText(body));
  $("quote-line").textContent = `About ${site.fromStroops(body.quotedXlm)} XLM on AXIS right now.`;
  $("ticket-quote").textContent = `${site.fromStroops(body.quotedXlm)} XLM`;
  if (!maxEdited) $("max-xlm").value = site.fromStroops(body.maxXlm);
  const resolvedReq = { ...request, maxXlm: $("max-xlm").value ? site.toStroops($("max-xlm").value) : body.maxXlm };
  lastPreview = { key: previewKey(resolvedReq), body, at: Date.now() };
  syncTicket();
  setState("live-quote", "Check the orders to see who would fill this payment.");
  return body;
}

function showPaid({ merchant, invoiceId }) {
  setState("filled", "This invoice is already paid.");
  const link = document.createElement("a");
  link.href = `/receipt?${new URLSearchParams({ merchant, invoice: invoiceId })}`;
  link.textContent = " See the receipt.";
  $("detail").append(link);
}

function resetLink() {
  issueHash = null;
  $("pay-link").value = "";
  $("open-link").removeAttribute("href");
  $("receipt-link").removeAttribute("href");
  $("link-box").hidden = true;
  $("new-invoice").hidden = true;
  $("issue-btn").hidden = mode() !== "request";
  $("issue-btn").textContent = $("merchant").value ? "Issue invoice" : "Connect Freighter to issue";
}

async function broadcast(transaction) {
  const { rpcUrl } = await site.api("/health");
  if (!rpcUrl) throw new Error(site.reasonText({ reason: "setup-required" }));
  for (let attempt = 0; attempt < 5; attempt++) {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: { transaction } }),
    });
    const { result, error } = await response.json();
    if (error) throw new Error(error.message ?? "Stellar RPC request failed.");
    if (result.hash && ["PENDING", "DUPLICATE"].includes(result.status)) return result.hash;
    if (result.status !== "TRY_AGAIN_LATER") break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("Stellar testnet did not accept the issuance transaction. Try again.");
}

async function waitForIssue(hash) {
  setState("submitted", "Waiting for the testnet ledger.");
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await site.api("/result", { hash });
    // Issuance returns no payment receipt, so ok can be false even on success.
    if (result.status === "SUCCESS") return;
    if (result.status === "FAILED") {
      issueHash = null;
      throw new Error(site.reasonText(result));
    }
    if (result.status !== "NOT_FOUND") throw new Error(site.reasonText(result));
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("The ledger has not confirmed issuance yet. Check again before signing another invoice.");
}

async function issueInvoice() {
  const merchant = $("merchant").value;
  if (!merchant) {
    setState("signing", "Connect your testnet account, then review the invoice.");
    await site.connectWallet();
    return;
  }
  if (!/^G[A-Z2-7]{55}$/.test(merchant)) throw new Error("Connect a Freighter G… account on Stellar testnet.");
  const invoice = $("request-invoice").value.trim();
  if (!invoice) throw new Error("Enter an invoice ID.");
  const usdc = site.toStroops($("request-amount").value);
  const amount = site.fromStroops(usdc);
  setState("issuing", "Checking your Freighter account.");
  if ((await site.restoreWallet()) !== merchant) throw new Error("Reconnect Freighter on testnet and check the receiving account.");

  let existing = false;
  if (!issueHash) {
    const prepared = await site.api("/issue", { merchant, invoiceId: invoice, usdc });
    if (prepared.ok) {
      setState("signing", `Sign invoice ${invoice} for ${amount} USDC in Freighter.`);
      const signed = await window.freighterApi.signTransaction(prepared.xdr, {
        networkPassphrase: prepared.networkPassphrase,
        address: merchant,
      });
      if (signed.error || !signed.signedTxXdr) {
        throw new Error(signed.error?.message ?? signed.error ?? "Freighter did not sign.");
      }
      issueHash = await broadcast(signed.signedTxXdr);
    } else if (prepared.reason === "already-issued") {
      existing = true;
    } else {
      throw new Error(site.reasonText(prepared));
    }
  }
  if (issueHash) await waitForIssue(issueHash);

  setState("checking", "Reading the issued amount back from the contract.");
  const status = await site.readInvoice(merchant, invoice);
  const problem = site.invoiceProblem(status, usdc);
  if (problem) {
    if (existing && status.issued && status.usdc !== usdc) throw new Error(site.reasonText({ reason: "already-issued" }));
    throw new Error(problem);
  }
  if (status.paid) return showPaid({ merchant, invoiceId: invoice });
  if (!status.canReceive) throw new Error(site.reasonText({ reason: "merchant-cannot-receive" }));
  const link = `${location.origin}/pay?${new URLSearchParams({ to: merchant, amount, invoice })}`;
  $("pay-link").value = link;
  $("open-link").href = link;
  $("receipt-link").href = `/receipt?${new URLSearchParams({ merchant, invoice, amount })}`;
  $("link-box").hidden = false;
  $("issue-btn").hidden = true;
  $("new-invoice").hidden = false;
  setState("link-ready", existing ? "This invoice was already issued. The amount matches the contract." : "Invoice confirmed on testnet. Send this link to your customer.");
}

function scheduleQuote() {
  quoteSeq += 1; // a reply still in flight is for the old inputs: drop it
  lastPreview = null;
  clearTimeout(quoteTimer);
  $("quote-line").textContent = "";
  $("ticket-quote").textContent = "—";
  if (!maxEdited) $("max-xlm").value = "";
  syncTicket();
  setState("idle");
  resetLink();
  if (mode() === "request") return;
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
    ? "Sign the invoice ID and USDC amount in Freighter. Once the contract confirms both, share the link. You need a funded Stellar testnet account with a USDC trustline."
    : "Check the amount the merchant signed. Pay with Freighter on Stellar testnet and get unused XLM back in the same transaction.";
  if (request) {
    if (!$("request-invoice").value) $("request-invoice").value = randomInvoiceId();
    $("merchant").value = site.storedAddress() ?? "";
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
    history.replaceState(null, "", mode() === "request" ? "/pay?request" : "/pay");
    scheduleQuote();
  });
}
for (const id of ["to", "invoice", "amount", "request-amount", "request-invoice"]) {
  $(id).addEventListener("input", () => {
    if (id === "amount") maxEdited = false;
    scheduleQuote();
  });
}
$("max-xlm").addEventListener("input", () => {
  maxEdited = Boolean($("max-xlm").value);
  scheduleQuote();
});

$("new-invoice").addEventListener("click", () => {
  $("request-invoice").value = randomInvoiceId();
  scheduleQuote();
  $("request-amount").focus();
});

$("copy-link").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("pay-link").value);
    $("copy-link").textContent = "Copied";
    setTimeout(() => ($("copy-link").textContent = "Copy"), 1500);
  } catch {
    $("pay-link").select();
    $("detail").textContent = "Copy the selected link manually.";
  }
});

window.addEventListener("backed-wallet", () => {
  if (mode() === "request") {
    if ($("merchant").value === site.storedAddress()) return;
    $("merchant").value = site.storedAddress() ?? "";
  }
  scheduleQuote();
});
window.addEventListener("backed-wallet-error", (event) => setState("request-failed", event.detail));

$("pay-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (mode() === "request") {
    if ($("issue-btn").disabled || $("issue-btn").hidden) return;
    const controls = document.querySelectorAll("#pay-form input, #pay-form button, #connect-btn");
    for (const control of controls) control.disabled = true;
    try {
      await issueInvoice();
    } catch (error) {
      setState(issueHash ? "unconfirmed" : "request-failed", error.message);
    } finally {
      for (const control of controls) control.disabled = false;
      if ($("merchant").value) $("issue-btn").textContent = issueHash ? "Check issuance" : "Issue invoice";
    }
    return;
  }
  if ($("preview-btn").disabled) return;
  clearTimeout(quoteTimer);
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
  const body = cached ?? await refreshQuote();
  $("preview-btn").disabled = false;
  if (!body?.ok) return;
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
resetLink();
if (mode() === "pay") refreshQuote();
