function stamp(value) {
  return value ? value.replace("T", " ").replace(/\.\d+Z$/, " UTC") : "";
}

function applyBook(report) {
  for (const node of document.querySelectorAll("[data-book]")) {
    const value = node.dataset.book.split(".").reduce((acc, part) => acc?.[part], report);
    if (value !== undefined && value !== null && value !== "") node.textContent = String(value);
  }
  for (const node of document.querySelectorAll("[data-book-time]")) {
    node.textContent = stamp(report.measuredAt);
  }
  const order = document.querySelector("[data-book-order]");
  if (order && report.example?.orderId) {
    order.textContent = report.example.orderId;
    if (report.example.txHash) {
      order.href = `https://stellar.expert/explorer/testnet/tx/${report.example.txHash}`;
    }
  }
  const owner = document.querySelector("[data-book-owner]");
  if (owner && report.example?.owner) {
    owner.textContent = report.example.owner;
    owner.href = `https://stellar.expert/explorer/testnet/account/${report.example.owner}`;
  }
}

async function loadBook() {
  const live = await fetch("/book");
  if (live.ok) {
    applyBook(await live.json());
    return;
  }
  const snapshot = await fetch("/book.json");
  if (snapshot.ok) applyBook(await snapshot.json());
}

loadBook().catch(() => {});
