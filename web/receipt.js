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

async function merchantReceipt(merchant, invoice, billed, attempt = 0) {
  const query = new URLSearchParams({ merchant, invoice });
  const status = await site.api(`/invoice?${query}`).catch(() => ({ ok: false, reason: "server-error" }));
  const rows = [
    ["Merchant", merchant],
    ["Invoice", invoice],
  ];
  if (!status.ok) {
    show({ kind: "refused", kicker: "Error", title: "Could not read this invoice", body: site.reasonText(status), rows });
    return;
  }
  if (!status.paid) {
    const note = status.canReceive === false ? `${site.reasonText({ reason: "merchant-cannot-receive" })} ` : "";
    show({ kind: "pending", kicker: "Waiting", title: "Not paid yet", body: `${note}This page checks the contract every few seconds.`, rows });
    if (attempt < POLL_LIMIT) setTimeout(() => merchantReceipt(merchant, invoice, billed, attempt + 1), POLL_MS);
    return;
  }
  const { receipt, hash } = status;
  const usdc = site.fromStroops(receipt.usdc);
  let short = false;
  try {
    short = Boolean(billed) && BigInt(receipt.usdc) < BigInt(site.toStroops(billed));
  } catch {
    short = false;
  }
  show({
    kind: short ? "refused" : "filled",
    kicker: short ? "Underpaid" : "Paid",
    title: short ? `Only ${usdc} of ${billed} USDC received` : `${usdc} USDC received`,
    body: short
      ? "This invoice ID was paid with less than you billed. Send your customer a new link with a new ID."
      : "Recorded by the Backed contract. This invoice ID cannot be paid again.",
    rows: [
      ...rows,
      ["Amount", `${usdc} USDC`],
      ["Payer", receipt.payer],
      ["Payer spent", `${site.fromStroops(receipt.xlm)} XLM`],
      ["Paid at", `${new Date(receipt.paidAt * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`],
      ["Ledger", String(receipt.ledger)],
    ],
    hash,
  });
}

function payerReceipt(stored) {
  const { status, hash, merchant, invoiceId, usdc, payer, outcome } = stored;
  const amount = site.fromStroops(usdc);
  const rows = [
    ["Merchant", merchant],
    ["Invoice", invoiceId],
    ["Amount", `${amount} USDC`],
    ["Payer", payer],
  ];
  const merchantLink = `/receipt?${new URLSearchParams({ merchant, invoice: invoiceId, amount })}`;
  if (outcome?.ok) {
    const skipped = outcome.skipped.length ? ` AXIS skipped ${outcome.skipped.length} order(s) that could not pay.` : "";
    show({
      kind: "filled",
      kicker: "Paid",
      title: "Invoice paid",
      body: `The merchant received ${amount} USDC. You spent ${site.fromStroops(outcome.xlm)} XLM.${skipped}`,
      rows,
      hash,
      merchantLink,
    });
  } else if (status === "FAILED") {
    show({
      kind: "refused",
      kicker: "Failed",
      title: "Payment did not go through",
      body: `${site.reasonText(outcome)} Nothing moved; only the network fee was charged.`,
      rows,
      hash,
      merchantLink,
    });
  } else {
    show({
      kind: "unconfirmed",
      kicker: "Unconfirmed",
      title: "Not confirmed yet",
      body: "Check the merchant receipt before paying again.",
      rows,
      hash,
      merchantLink,
    });
  }
}

const params = new URLSearchParams(location.search);
const stored = sessionStorage.getItem("backed.receipt");
if (params.get("merchant") && params.get("invoice")) {
  $("next-link").href = "/pay?request";
  $("next-link").textContent = "Request another";
  merchantReceipt(params.get("merchant"), params.get("invoice"), params.get("amount"));
} else if (stored) {
  payerReceipt(JSON.parse(stored));
} else {
  $("receipt-empty").hidden = false;
}
