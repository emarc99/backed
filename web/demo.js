import { createDemo } from "./wallet.js";

const $ = (id) => document.getElementById(id);
const explorer = "https://stellar.expert/explorer/testnet";
const xlm = (amount) => `${Number(amount) / 1e7} XLM`;
const text = (id, value) => { $(id).textContent = value; };
const show = (id, visible) => { $(id).hidden = !visible; };
let demo, order, paid, quoted, busy, expiry;

function status(message, state = "idle") {
  text("status", message);
  $("status").dataset.state = state;
}

function controls() {
  const submitted = Boolean(demo?.hash);
  for (const button of document.querySelectorAll("button")) button.disabled = busy;
  show("start", !demo);
  show("restart", !busy && !!demo && (!submitted || !!paid || demo.failed));
  show("approve", !!quoted && !submitted);
  show("refresh", !!order && !submitted);
  show("checks", !!order && (!submitted || !!paid));
  show("short", !submitted && !$("short").dataset.checked);
  show("budget", !submitted && !$("budget").dataset.checked);
  show("duplicate", !!paid && !$("duplicate").dataset.checked);
  show("receipt", submitted);
  show("recheck", submitted && !paid && !demo.failed);
  show("explorer", submitted);
  if (submitted) $("explorer").href = `${explorer}/tx/${demo.hash}`;
}

async function run(work) {
  if (busy) return;
  busy = true;
  controls();
  try {
    await work();
  } catch (error) {
    const pending = demo?.hash && !paid && !demo.failed;
    if (demo?.failed) {
      text("state", "Failed");
      text("title", "Payment failed");
      text("intro", "The transaction failed on the ledger. Check the receipt or start a new demo.");
    } else if (pending) {
      text("state", "Check ledger");
      text("title", "Awaiting verification");
      text("intro", "Check the same transaction again. This won’t send another payment.");
    } else if (demo && !order) {
      text("state", "Setup interrupted");
      text("title", "Setup interrupted");
      text("intro", "No invoice payment was signed. Start a new demo when testnet is ready.");
    }
    const detail = error.message === "Failed to fetch" ? "Couldn’t reach testnet. Check your connection." : error.message;
    status(detail, "request-failed");
  } finally {
    busy = false;
    controls();
  }
}

function totals(spent, refund) {
  text("cost", xlm(spent));
  text("refund", xlm(refund));
  show("refund-row", true);
}

async function refresh() {
  clearTimeout(expiry);
  quoted = false;
  text("cost", "—");
  show("refund-row", false);
  status("Reading invoice terms and simulating the AXIS fill…");
  const { spent, until } = await demo.refresh();
  quoted = true;
  text("state", "Open");
  totals(spent, 10_000_000n - spent);
  status(`On-chain amount verified. Estimated spend: ${xlm(spent)}.`, "preview-ready");
  expiry = setTimeout(() => {
    quoted = false;
    if (busy || demo.hash) return;
    text("cost", "Expired");
    show("refund-row", false);
    status("Refresh the quote to approve this payment.");
    controls();
  }, Math.max(0, until - Date.now()));
}

$("start").addEventListener("click", () => run(async () => {
  if (!window.StellarSdk) throw new Error("Stellar SDK unavailable. Reload this page.");
  const res = await fetch("/demo-config", { cache: "no-store", signal: AbortSignal.timeout(10000) });
  const config = await res.json();
  if (!res.ok) throw new Error(config.detail || "Testnet demo unavailable.");
  demo = createDemo(window.StellarSdk, config, status);
  text("title", "Setting up on testnet");
  text("state", "Creating");
  text("intro", "Keep this tab open while the setup transactions confirm. No invoice payment has been signed.");
  order = await demo.setup();
  text("title", "Review and approve");
  text("intro", "Approve one transfer from the contract wallet. AXIS must fill the exact invoice or the payment fails.");
  text("state", "Issued");
  text("invoice", order.invoice);
  text("order", order.orderId.toString());
  text("payer", order.wallet);
  text("merchant", order.merchant);
  $("payer").href = `${explorer}/contract/${order.wallet}`;
  $("merchant").href = `${explorer}/account/${order.merchant}`;
  $("issue").href = `${explorer}/tx/${order.issuedHash}`;
  $("receipt").href = `/receipt?${new URLSearchParams({ merchant: order.merchant, invoice: order.invoice })}`;
  show("details", true);
  show("issue", true);
  await refresh();
}));

const refusals = {
  short: "0.09 USDC refused: the invoice requires 0.1 USDC.",
  budget: "0.1 XLM cap refused: AXIS cannot fill within that budget.",
  duplicate: "Duplicate refused: the original receipt is unchanged.",
};
for (const [kind, label] of Object.entries(refusals)) {
  $(kind).addEventListener("click", () => run(async () => {
    status("Simulating and checking the invoice on testnet…");
    const code = await demo.refuse(kind);
    const row = document.createElement("li");
    row.textContent = `Simulation #${code} · ${label}`;
    $("proof").append(row);
    $(kind).dataset.checked = "true";
    if (paid || ($("short").dataset.checked && $("budget").dataset.checked)) text("checks-title", "Refusal results");
    status(paid ? "Still paid. No new transaction submitted." : "Invoice still open. No transaction submitted.", "preview-ready");
  }));
}

async function settle(recheck) {
  status(recheck ? "Checking ledger confirmation…" : "Verifying the bounded wallet authorization…");
  paid = await (recheck ? demo.recheck() : demo.pay());
  clearTimeout(expiry);
  text("title", "Invoice paid");
  text("checks-title", "Try a duplicate");
  text("intro", "The merchant received exactly 0.1 USDC. The contract receipt matches both balances.");
  text("state", "Paid");
  $("ticket").dataset.state = "filled";
  text("cost-label", "Wallet spent");
  text("refund-label", "Refunded");
  totals(paid.spent, paid.refund);
  text("note", `Confirmed on Stellar testnet · Ledger ${paid.ledger}`);
  status(`Spent ${xlm(paid.spent)}. Returned ${xlm(paid.refund)} to the wallet.`, "filled");
}

$("refresh").addEventListener("click", () => run(refresh));
$("approve").addEventListener("click", () => run(() => settle(false)));
$("recheck").addEventListener("click", () => run(() => settle(true)));
status("");
controls();
