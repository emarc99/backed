const site = window.backedSite;
const $ = (id) => document.getElementById(id);
const POLL_MS = 5000;
const POLL_LIMIT = 120;

function show({ kind, kicker, title, body, rows, hash, merchantLink }) {
  $("receipt-empty").hidden = true;
  $("result").hidden = false;
  $("result").dataset.kind = kind;
  $("result-kicker").textContent = kicker;
  $("result-title").textContent = title;
  $("result-body").textContent = body;
  $("result-rows").replaceChildren(
    ...rows.map(([label, value]) => {
      const row = document.createElement("div");
      const term = document.createElement("dt");
      const detail = document.createElement("dd");
      term.textContent = label;
      detail.textContent = value;
      detail.className = "mono";
      row.append(term, detail);
      return row;
    }),
  );
  $("result-hash").replaceChildren();
  if (hash) {
    const link = document.createElement("a");
    link.href = `https://stellar.expert/explorer/testnet/tx/${hash}`;
    link.textContent = hash;
    $("result-hash").append(link);
  }
  $("merchant-link").hidden = !merchantLink;
  if (merchantLink) $("merchant-link").href = merchantLink;
}

function xlmValue(stroops) {
  return `${site.fromStroops(stroops)} XLM (${stroops} stroops)`;
}

async function readReceipt(request, attempt = 0) {
  const { merchant, invoice, expectedUsdc, legacy, payment } = request;
  const rows = [
    ["Merchant", merchant],
    ["Invoice", invoice],
  ];
  const merchantLink = payment ? `/receipt?${new URLSearchParams({ merchant, invoice })}` : null;
  const base = { rows, hash: payment?.hash, merchantLink };
  if (payment?.status === "FAILED") {
    show({
      ...base,
      kind: "refused",
      kicker: "Failed",
      title: "Payment did not go through",
      body: `${site.reasonText(payment.outcome)} Only the network fee was charged.`,
    });
    return;
  }
  if (!attempt) {
    show({ ...base, kind: "pending", kicker: "Checking", title: "Reading the invoice", body: "Checking the contract on Stellar testnet." });
  }

  const status = await site.readInvoice(merchant, invoice, legacy);
  const problem = legacy ? (!status.ok && site.reasonText(status)) : site.invoiceProblem(status, expectedUsdc);
  if (problem) {
    show({ ...base, kind: payment ? "unconfirmed" : "refused", kicker: "Not verified", title: "Could not verify this invoice", body: problem });
    return;
  }
  if (!status.paid) {
    if (legacy) {
      show({ ...base, kind: "unconfirmed", kicker: "Historical", title: "No legacy receipt found", body: "The old contract did not return a payment for this invoice ID." });
      return;
    }
    rows.push(["Issued", `${site.fromStroops(status.usdc)} USDC`]);
    const note = status.canReceive === false ? `${site.reasonText({ reason: "merchant-cannot-receive" })} ` : "";
    const retry = attempt < POLL_LIMIT;
    show({
      ...base,
      kind: "pending",
      kicker: "Waiting",
      title: payment ? "Payment not confirmed yet" : "Not paid yet",
      body: `${note}${payment ? "Do not pay again. " : ""}${retry ? "This page checks the contract every few seconds." : "Refresh to check again."}`,
    });
    if (retry) setTimeout(() => readReceipt(request, attempt + 1), POLL_MS);
    return;
  }

  const { receipt, hash } = status;
  if (!receipt?.payer || !/^\d+$/.test(receipt.usdc) || !/^\d+$/.test(receipt.xlm) ||
      (!legacy && (!/^\d+$/.test(receipt.maxXlm) || BigInt(receipt.maxXlm) < BigInt(receipt.xlm)))) {
    show({ ...base, kind: "unconfirmed", kicker: "Not verified", title: "Incomplete receipt", body: "Could not verify the contract’s payment details. Check again before paying." });
    return;
  }
  if (payment) {
    // The RPC only keeps invoice events (and therefore the hash) for a limited time.
    const sameTransaction = hash ? hash === payment.hash : payment.status === "SUCCESS" && payment.outcome?.ok;
    if (!sameTransaction || receipt.payer !== payment.payer) {
      show({ ...base, kind: "unconfirmed", kicker: "Not verified", title: "Payment could not be matched", body: "The contract record could not be matched to your transaction. Check the merchant receipt before paying again." });
      return;
    }
  }

  const amount = site.fromStroops(receipt.usdc);
  rows.push(["Amount", `${amount} USDC`], ["Payer", receipt.payer]);
  if (legacy) {
    rows.push(["Payer spent", `${site.fromStroops(receipt.xlm)} XLM`]);
  } else {
    const refund = BigInt(receipt.maxXlm) - BigInt(receipt.xlm);
    rows.push(["Maximum XLM", xlmValue(receipt.maxXlm)], ["XLM spent", xlmValue(receipt.xlm)], ["XLM refunded", xlmValue(refund)]);
  }
  if (receipt.paidAt) rows.push(["Paid at", `${new Date(receipt.paidAt * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`]);
  if (receipt.ledger) rows.push(["Ledger", String(receipt.ledger)]);
  const differs = legacy && expectedUsdc !== undefined && expectedUsdc !== receipt.usdc;
  const skipped = payment?.outcome?.skipped?.length;
  show({
    ...base,
    kind: differs ? "refused" : "filled",
    kicker: legacy ? "Historical · unbound" : "Paid",
    title: payment ? "Invoice paid" : `${amount} USDC received`,
    body: legacy
      ? (differs ? "This amount differs from the link. The old contract did not bind an amount to the invoice ID." : "This record shows what was paid, not what was originally billed.")
      : `The contract confirms the full ${amount} USDC. This invoice cannot be paid again.${skipped ? ` AXIS skipped ${skipped} order(s).` : ""}`,
    hash: hash ?? payment?.hash,
  });
}

const params = new URLSearchParams(location.search);
if (params.has("merchant") || params.has("invoice") || params.has("legacy")) {
  const legacy = params.get("legacy") === "1";
  if (legacy) $("receipt-lede").textContent = "Historical, unbound receipt. The original testnet contract recorded a payment without a merchant-signed invoice amount.";
  $("next-link").href = "/pay?request";
  $("next-link").textContent = "Request another";
  try {
    const expectedUsdc = params.has("amount") ? site.toStroops(params.get("amount")) : undefined;
    readReceipt({ merchant: params.get("merchant") ?? "", invoice: params.get("invoice") ?? "", expectedUsdc, legacy });
  } catch (error) {
    show({ kind: "refused", kicker: "Invalid link", title: "Check the receipt amount", body: error.message, rows: [] });
  }
} else {
  const payment = JSON.parse(sessionStorage.getItem("backed.receipt"));
  if (payment) {
    readReceipt({ merchant: payment.merchant, invoice: payment.invoiceId, expectedUsdc: payment.usdc, payment });
  } else {
    $("receipt-empty").hidden = false;
  }
}
