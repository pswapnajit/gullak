// Gullak page: make a payment link (shop), or pay one (customer).

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// A sensible first currency from the browser's region.
const REGION_CURRENCY = { IN: "inr", GB: "gbp", CA: "cad", AU: "aud", SG: "sgd", MY: "myr", PH: "php", ID: "idr", NG: "ngn", BR: "brl", JP: "jpy", AE: "aed", US: "usd" };
const EURO = ["DE", "FR", "ES", "IT", "NL", "PT", "IE", "BE", "AT", "FI", "GR"];

function money(amount, currency) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase() }).format(amount);
}
async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Something went wrong (${res.status})`);
  return body;
}
function provider() {
  return window.phantom?.solana ?? window.solflare ?? window.backpack ?? window.solana ?? null;
}
async function connectWallet() {
  const p = provider();
  if (!p) throw new Error("No Solana wallet in this browser. Install Phantom or Solflare, or scan the code with your phone.");
  const res = await p.connect();
  return (res?.publicKey ?? p.publicKey).toString();
}

// ---------- shop: make a payment link ----------

let rate = null;
async function showCreate() {
  $("create").hidden = false;
  const currencies = await api("/v1/currencies");
  const region = (navigator.language.split("-")[1] || "").toUpperCase();
  const guess = REGION_CURRENCY[region] ?? (EURO.includes(region) ? "eur" : "usd");
  $("currency").innerHTML = Object.entries(currencies)
    .map(([code, c]) => `<option value="${code}" ${code === guess ? "selected" : ""}>${code.toUpperCase()}</option>`)
    .join("");
  $("shop").value = localStorage.getItem("gullak.shop") ?? "";
  const update = async () => {
    const amount = Number($("amount").value.replace(/,/g, ""));
    const currency = $("currency").value;
    try {
      if (!rate || rate.currency !== currency) rate = await api(`/v1/rates?currency=${currency}`);
      const per = money(rate.fiatPerUsdc, currency);
      $("rateLine").textContent = amount > 0
        ? `= ${(Math.ceil((amount / rate.fiatPerUsdc) * 100) / 100).toFixed(2)} USDC at CoinGecko's rate (${per} per USDC)`
        : `CoinGecko's rate: ${per} per USDC`;
    } catch (e) {
      $("rateLine").textContent = e.message;
    }
  };
  $("amount").addEventListener("input", update);
  $("currency").addEventListener("change", update);
  update();
  $("useWallet").onclick = async () => {
    try {
      $("shop").value = await connectWallet();
    } catch (e) {
      $("createError").textContent = e.message;
    }
  };
  $("billForm").onsubmit = async (ev) => {
    ev.preventDefault();
    $("createError").textContent = "";
    $("makeLink").disabled = true;
    try {
      const shop = $("shop").value.trim();
      const inv = await api("/v1/invoices", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shop, amount: Number($("amount").value.replace(/,/g, "")), currency: $("currency").value, label: $("label").value }),
      });
      localStorage.setItem("gullak.shop", shop);
      location.href = `/i/${inv.id}`;
    } catch (e) {
      $("createError").textContent = e.message;
      $("makeLink").disabled = false;
    }
  };
}

// ---------- the bill ----------

let bill = null;
let payer = null; // a connected wallet, which can sign
let previewing = null; // an address being checked, which can't

function renderBill(inv) {
  bill = inv;
  document.title = `${money(inv.amount, inv.currency)} · ${inv.label} · Gullak`;
  $("billLabel").textContent = `${inv.label} · to ${short(inv.shop)}`;
  $("billAmount").textContent = money(inv.amount, inv.currency);
  const at = new Date(inv.rateAt * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  $("billUsdc").textContent = inv.currency === "usd"
    ? `${inv.usdc.toFixed(2)} USDC`
    : `${inv.usdc.toFixed(2)} USDC · ${money(inv.fiatPerUsdc, inv.currency)} per USDC, CoinGecko rate at ${at}`;
  const s = $("billStatus");
  if (inv.status === "paid") {
    s.className = "status paid";
    s.innerHTML = `Paid ✓ <a href="https://solscan.io/tx/${esc(inv.signature)}" target="_blank" rel="noopener" class="fine">receipt</a>`;
    $("payArea").hidden = true;
    $("shareBox").hidden = true;
  } else if (inv.expired) {
    s.className = "status expired";
    s.textContent = "This link has expired";
    $("payArea").hidden = true;
  } else {
    s.className = "status waiting";
    s.textContent = "Waiting for payment";
  }
}

async function showBill(id) {
  $("bill").hidden = false;
  const inv = await api(`/v1/invoices/${id}`);
  renderBill(inv);
  const link = `${location.origin}/v1/pay/${id}`;
  const solanaPay = `solana:${encodeURIComponent(link)}`;
  const qr = qrcode(0, "M");
  qr.addData(solanaPay);
  qr.make();
  $("qr").innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  $("solanaPayLink").href = solanaPay;
  $("shareUrl").value = location.href;
  $("copy").onclick = async () => {
    await navigator.clipboard.writeText(location.href).catch(() => {});
    $("copy").textContent = "Copied";
  };
  $("connect").onclick = async () => {
    try {
      payer = await connectWallet();
      previewing = null;
      $("connect").textContent = `Connected: ${short(payer)}`;
      await loadOptions(payer);
    } catch (e) {
      $("walletLine").textContent = e.message;
    }
  };
  $("previewToggle").onclick = () => {
    $("previewForm").hidden = !$("previewForm").hidden;
    $("previewAddress").focus();
  };
  $("previewForm").onsubmit = async (ev) => {
    ev.preventDefault();
    const a = $("previewAddress").value.trim();
    if (!WALLET.test(a)) return ($("walletLine").textContent = "That doesn't look like a Solana address.");
    previewing = a;
    await loadOptions(a);
  };
  poll(id);
}

async function poll(id) {
  const started = Date.now();
  while (bill?.status === "open" && !bill.expired && Date.now() - started < 30 * 60_000) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      renderBill(await api(`/v1/invoices/${id}`));
    } catch {}
  }
}

async function loadOptions(address) {
  $("walletLine").textContent = `Checking what ${short(address)} holds, with CoinGecko prices…`;
  $("options").innerHTML = "";
  $("skippedBox").hidden = true;
  try {
    const r = await api(`/v1/invoices/${bill.id}/options?wallet=${address}`);
    $("walletLine").textContent = r.options.length
      ? payer === address
        ? "Choose how to pay. Every option is compared with CoinGecko's market price."
        : `What ${short(address)} could pay with. Connect that wallet to pay.`
      : "Nothing in this wallet can pay this bill.";
    $("options").innerHTML = r.options
      .map((o, i) => {
        const fiat = money(bill.amount * (1 + Math.max(0, o.overPct) / 100), bill.currency);
        const tag = i === 0 ? `<span class="tag">${o.mint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" ? "No swap" : "Best price"}</span>` : "";
        return `<div class="option" data-mint="${esc(o.mint)}">
          ${o.image ? `<img src="${esc(o.image)}" alt="">` : `<img alt="">`}
          <div class="what"><b>${esc(o.symbol)}${tag}</b><span>${esc(o.line)} About ${fiat}.</span></div>
          <button class="${i === 0 ? "" : "ghost"}" data-pay="${esc(o.mint)}">${payer === address ? "Pay" : "Check"}</button>
        </div><div class="result" id="r-${esc(o.mint)}"></div>`;
      })
      .join("");
    for (const b of $("options").querySelectorAll("button[data-pay]")) b.onclick = () => pay(b.dataset.pay, b);
    if (r.skipped.length) {
      $("skipped").innerHTML = r.skipped.map((s) => `<li><b>${esc(s.symbol)}</b>: ${esc(s.reason)}</li>`).join("");
      $("skippedBox").hidden = false;
    }
  } catch (e) {
    $("walletLine").textContent = e.message;
  }
}

let web3 = null;
async function loadWeb3() {
  if (web3) return web3;
  await new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = "/vendor/web3.min.js";
    s.onload = ok;
    s.onerror = fail;
    document.head.appendChild(s);
  });
  return (web3 = window.solanaWeb3);
}

async function pay(mint, button) {
  const out = $(`r-${mint}`);
  const account = payer ?? previewing;
  button.disabled = true;
  out.innerHTML = `<p class="notice warn">Building the payment and checking it on Solana first…</p>`;
  try {
    const p = await api(`/v1/pay/${bill.id}?mint=${mint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account }),
    });
    if (!p.simulation.ok) {
      out.innerHTML = `<p class="notice warn">${esc(p.simulation.error)}. Nothing was sent.</p>`;
      button.disabled = false;
      return;
    }
    if (account !== payer) {
      out.innerHTML = `<p class="notice">Checked on Solana: this payment would go through. ${esc(p.message)}. Connect this wallet to approve it.</p>`;
      button.disabled = false;
      return;
    }
    out.innerHTML = `<p class="notice warn">Checked: it will go through. Approve it in your wallet.</p>`;
    const { VersionedTransaction } = await loadWeb3();
    const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(p.transaction), (c) => c.charCodeAt(0)));
    const sent = await provider().signAndSendTransaction(tx);
    const sig = sent?.signature ?? sent;
    out.innerHTML = `<p class="notice">Sent. Waiting for Solana to confirm… <a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">view</a></p>`;
  } catch (e) {
    out.innerHTML = `<p class="notice warn">${esc(e.message || "The wallet didn't send it")}. Nothing was paid.</p>`;
    button.disabled = false;
  }
}

// ---------- route ----------

const m = location.pathname.match(/^\/i\/([1-9A-HJ-NP-Za-km-z]{32,44})$/);
if (m) showBill(m[1]).catch((e) => {
  $("bill").innerHTML = `<section class="card billcard"><p class="big">?</p><p>${esc(e.message)}</p><p><a href="/">Make a new payment link</a></p></section>`;
});
else showCreate();
