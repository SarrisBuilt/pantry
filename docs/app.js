const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/* Smart cart planner demo */

// Synthetic sample data. Every price and fee is made up for this page.
// Fees are repeated as text on the store buttons in index.html.
const STORES = {
  aldi: { label: 'Aldi', deliveryFeeCents: 399, serviceFeePct: 0.05, freeOverCents: 3500, minOrderCents: 1000 },
  target: { label: 'Target', deliveryFeeCents: 299, serviceFeePct: 0.05, freeOverCents: 3500, minOrderCents: 1000 },
  costco: { label: 'Costco', deliveryFeeCents: 599, serviceFeePct: 0.08, freeOverCents: 3500, minOrderCents: 2000 },
};

const ITEMS = {
  milk: { name: 'Organic Whole Milk', qty: 2, prices: { aldi: 369, target: 479, costco: 629 } },
  chicken: { name: 'Chicken Thighs 2 lb', qty: 1, prices: { aldi: 649, target: 949, costco: 599 } },
  spinach: { name: 'Organic Baby Spinach', qty: 1, prices: { aldi: 249, target: 399, costco: 599 } },
  yogurt: { name: 'Greek Yogurt 32 oz', qty: 1, prices: { aldi: 729, target: 549, costco: 799 } },
  sourdough: { name: 'Sourdough Boule', qty: 1, prices: { aldi: 849, target: 499, costco: 849 } },
};

// One subset of stores: each item takes its cheapest store by fee-scaled price,
// then delivery, service and minimums are applied to each store's subtotal.
function planFor(storeIds, itemIds) {
  const carts = new Map();
  for (const itemId of itemIds) {
    const { qty, prices } = ITEMS[itemId];
    let bestId = null;
    let bestCost = Infinity;
    for (const id of storeIds) {
      const cost = prices[id] * qty * (1 + STORES[id].serviceFeePct);
      if (cost < bestCost) {
        bestId = id;
        bestCost = cost;
      }
    }
    if (!carts.has(bestId)) carts.set(bestId, { id: bestId, itemIds: [], subtotal: 0 });
    const cart = carts.get(bestId);
    cart.itemIds.push(itemId);
    cart.subtotal += prices[bestId] * qty;
  }

  const plan = { carts: [...carts.values()], items: 0, total: 0, minimumsOk: true };
  for (const cart of plan.carts) {
    const store = STORES[cart.id];
    cart.delivery = cart.subtotal >= store.freeOverCents ? 0 : store.deliveryFeeCents;
    cart.service = Math.round(cart.subtotal * store.serviceFeePct);
    cart.total = cart.subtotal + cart.delivery + cart.service;
    cart.belowMinimum = cart.subtotal < store.minOrderCents;
    if (cart.belowMinimum) plan.minimumsOk = false;
    plan.items += cart.subtotal;
    plan.total += cart.total;
  }
  plan.carts.sort((a, b) => b.subtotal - a.subtotal);
  return plan;
}

// Same subset-enumeration heuristic as src/lib/optimizer.ts, minus the cases this
// sample data cannot reach (out of stock, missing links, service-fee minimums).
// Order minimums are relaxed only when no subset can meet them.
function optimize(storeIds, itemIds) {
  let best = null;
  let bestRelaxed = null;
  const better = (a, b) => !b || a.total < b.total
    || (a.total === b.total && a.carts.length < b.carts.length);

  for (let mask = 1; mask < (1 << storeIds.length); mask++) {
    const plan = planFor(storeIds.filter((_, i) => mask & (1 << i)), itemIds);
    if (plan.minimumsOk && better(plan, best)) best = plan;
    if (better(plan, bestRelaxed)) bestRelaxed = plan;
  }
  return best ?? bestRelaxed;
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const itemLabel = ({ name, qty }) => (qty > 1 ? `${name} x${qty}` : name);

const storeButtons = $$('[data-store]');
const itemButtons = $$('[data-item]');
const planBody = $('#plan-body');
const planTotal = $('#plan-total');
const cartReport = $('#cart-report');
const demoHint = $('#demo-hint');
const demoStatus = $('#demo-status');
const defaultHint = demoHint.textContent;

const isOn = (button) => button.getAttribute('aria-pressed') === 'true';

function savingsHtml(plan, storeIds, itemIds) {
  if (storeIds.length < 2) return 'Turn on another store to compare totals.';
  const priciest = storeIds
    .map((id) => planFor([id], itemIds))
    .reduce((a, b) => (b.total > a.total ? b : a));
  const [cart] = priciest.carts;
  const { label, minOrderCents } = STORES[cart.id];
  const caveat = cart.belowMinimum ? `, short of its ${money(minOrderCents)} minimum` : '';
  return `<strong>Save ${money(priciest.total - plan.total)}</strong> vs. buying it all at ${label} (${money(priciest.total)}${caveat}).`;
}

function cartHtml(cart) {
  const lines = cart.itemIds.map((itemId) => {
    const item = ITEMS[itemId];
    return `<li><span>${itemLabel(item)}</span><span>${money(item.prices[cart.id] * item.qty)}</span></li>`;
  }).join('');
  return `<div class="plan-store">
    <h3><span>${STORES[cart.id].label}</span><span>${money(cart.total)}</span></h3>
    <ul>${lines}
      <li class="fee"><span>Delivery</span><span>${cart.delivery ? money(cart.delivery) : 'Free'}</span></li>
      <li class="fee"><span>Service</span><span>${money(cart.service)}</span></li>
    </ul>
  </div>`;
}

// Redraws the exhibit and returns a one-line summary for screen readers.
function renderPlan() {
  const storeIds = storeButtons.filter(isOn).map((button) => button.dataset.store);
  const itemIds = itemButtons.filter(isOn).map((button) => button.dataset.item);

  for (const button of storeButtons) {
    button.setAttribute('aria-disabled', storeIds.length === 1 && isOn(button));
  }

  for (const button of itemButtons) {
    const { prices } = ITEMS[button.dataset.item];
    const cheapest = storeIds.reduce((a, b) => (prices[b] < prices[a] ? b : a));
    $('.item-price', button).textContent = `${money(prices[cheapest])} at ${STORES[cheapest].label}`;
    $('.item-state', button).textContent = isOn(button) ? 'need' : 'stocked';
  }

  if (!itemIds.length) {
    planTotal.textContent = money(0);
    planBody.innerHTML = '<p class="plan-empty">Everything is stocked. Mark an item as needed to plan a cart.</p>';
    cartReport.innerHTML = '<li><strong>No carts to fill</strong><span>Everything on the list is stocked.</span></li>';
    return 'Everything is stocked. No cart to plan.';
  }

  const plan = optimize(storeIds, itemIds);
  const short = plan.carts
    .filter((cart) => cart.belowMinimum)
    .map((cart) => `${STORES[cart.id].label} (${money(STORES[cart.id].minOrderCents)} minimum)`);

  planTotal.textContent = money(plan.total);
  planBody.innerHTML = `<p class="plan-sum">${money(plan.items)} items + ${money(plan.total - plan.items)} fees</p>
    <div class="plan-stores">${plan.carts.map(cartHtml).join('')}</div>
    ${short.length ? `<p class="plan-warn">Order minimums relaxed: this list is too small to meet them. Short at ${short.join(' and ')}.</p>` : ''}
    <p class="plan-save">${savingsHtml(plan, storeIds, itemIds)}</p>`;

  cartReport.innerHTML = plan.carts.map((cart) => {
    const count = cart.itemIds.length;
    const names = cart.itemIds.map((itemId) => itemLabel(ITEMS[itemId])).join(', ');
    return `<li><strong>✓ ${STORES[cart.id].label} · ${count}/${count} in cart</strong><span>${names}</span></li>`;
  }).join('');

  const split = plan.carts.map((cart) => `${STORES[cart.id].label} ${money(cart.total)}`).join(', ');
  const warning = short.length ? ` Short at ${short.join(' and ')}.` : '';
  return `Plan total ${money(plan.total)}: ${split}.${warning}`;
}

for (const button of [...storeButtons, ...itemButtons]) {
  button.disabled = false;
  button.addEventListener('click', () => {
    if (button.getAttribute('aria-disabled') === 'true') {
      demoHint.textContent = 'At least one store has to stay on.';
      demoStatus.textContent = demoHint.textContent;
      return;
    }
    button.setAttribute('aria-pressed', !isOn(button));
    demoHint.textContent = defaultHint;
    demoStatus.textContent = renderPlan();
  });
}

renderPlan();

/* Verified cart check */

const cardToggle = $('.card-toggle');
const cartCheck = $('#cart-check');

cardToggle.addEventListener('click', () => {
  cartCheck.hidden = !cartCheck.hidden;
  cardToggle.setAttribute('aria-expanded', !cartCheck.hidden);
});

/* Quickstart tabs */

const tabs = $$('[role="tab"]');

function selectTab(selected) {
  for (const tab of tabs) {
    const on = tab === selected;
    tab.setAttribute('aria-selected', on);
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
  }
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
    selectTab(target);
    target.focus();
  });
});

/* Copy buttons */

const copyStatus = $('#copy-status');

function legacyCopy(text, button) {
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
  document.body.append(area);
  area.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    // Blocked by the browser: the caller selects the text instead.
  }
  area.remove();
  button.focus({ preventScroll: true });
  return copied;
}

async function copyText(text, button) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied: try the older route.
  }
  return legacyCopy(text, button);
}

for (const button of $$('.copy')) {
  const label = $('.copy-text', button);
  const pre = $('pre', button.closest('.code'));
  let timer;

  button.addEventListener('click', async () => {
    const copied = await copyText(pre.textContent, button);
    if (!copied) getSelection().selectAllChildren(pre);

    label.textContent = copied ? 'Copied' : 'Select text';
    button.classList.toggle('is-copied', copied);
    copyStatus.textContent = copied
      ? 'Copied to clipboard.'
      : 'Copying is blocked. The text is selected, so you can copy it yourself.';

    clearTimeout(timer);
    timer = setTimeout(() => {
      label.textContent = 'Copy';
      button.classList.remove('is-copied');
      copyStatus.textContent = '';
    }, 2000);
  });
}
