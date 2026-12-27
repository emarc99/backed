const stored = sessionStorage.getItem("backed.receipt");
if (!stored) {
  document.getElementById("receipt-empty").hidden = false;
} else {
  const receipt = JSON.parse(stored);
  const invoice = receipt.mode === "invoice";
  const result = document.getElementById("result");
  result.hidden = false;
  result.dataset.kind = receipt.kind;
  document.getElementById("result-kicker").textContent =
    receipt.kind === "filled" ? "Filled" : receipt.kind === "unconfirmed" ? "Unconfirmed" : "Refused";
  document.getElementById("result-title").textContent =
    receipt.kind === "filled" ? "The take filled" : receipt.kind === "unconfirmed" ? "The take is not confirmed" : "The take refused";
  document.getElementById("result-body").textContent = receipt.body;
  document.getElementById("receipt-sold-label").textContent = invoice ? "Exact USDC" : "Sold";
  document.getElementById("receipt-min-label").textContent = invoice ? "Maximum XLM" : "Minimum";
  document.getElementById("receipt-sold").textContent = `${receipt.sold} ${invoice ? "USDC" : "XLM"}`;
  document.getElementById("receipt-min").textContent = `${receipt.min} ${invoice ? "XLM" : "USDC"}`;
  document.getElementById("receipt-trader").textContent = receipt.trader;
  const hashEl = document.getElementById("result-hash");
  if (receipt.hash) {
    const link = document.createElement("a");
    link.href = `https://stellar.expert/explorer/testnet/tx/${receipt.hash}`;
    link.textContent = receipt.hash;
    hashEl.append(link);
  }
}
