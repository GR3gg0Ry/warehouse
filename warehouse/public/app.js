const $ = (id) => document.getElementById(id);
let appState = { currentDate: '', orders: [], products: [] };
let toastTimer;

async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = response.status === 204 ? {} : await response.json();
  if (!response.ok) throw new Error(data.error || 'Ошибка выполнения запроса.');
  return data;
}

function notify(message, error = false) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.toggle('error', error);
  toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('hidden'), 3600);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[c]));
}

function formatDate(date) {
  return new Date(`${date}T00:00:00`).toLocaleDateString('ru-RU', {
    day:'numeric', month:'long', year:'numeric'
  });
}

async function refresh() {
  appState = await api('/api/state');
  render();
}

function render() {
  $('currentDate').textContent = formatDate(appState.currentDate);
  renderOrders();
  renderInventory();
}

function renderOrders() {
  const list = $('ordersList');
  $('emptyOrders').classList.toggle('hidden', appState.orders.length !== 0);
  list.innerHTML = appState.orders.map(order => `
    <article class="order-card">
      <div class="order-top">
        <div>
          <h3 class="order-name">${escapeHtml(order.customerName)}</h3>
          <div class="order-meta">
            <span>▦ ${formatDate(order.orderDate)}</span>
            <span class="order-id">ID: ${escapeHtml(order.id)}</span>
          </div>
        </div>
        <div class="order-actions">
          <button class="small-button" data-action="edit-order" data-id="${order.id}">Изменить</button>
          <button class="small-button danger" data-action="delete-order" data-id="${order.id}">Удалить</button>
        </div>
      </div>
      <div class="items-wrap">
        <div class="items-head">
          <strong>ПОЗИЦИИ ЗАКАЗА · ${order.items.length}</strong>
          <button class="small-button" data-action="add-item" data-id="${order.id}">＋ Добавить позицию</button>
        </div>
        ${order.items.length ? order.items.map(item => `
          <div class="item-row">
            <div>
              <div class="item-product">${escapeHtml(item.productName)}</div>
              <div class="item-sub">ID позиции: ${escapeHtml(item.id)}</div>
            </div>
            <div class="item-qty">${item.quantity} шт.</div>
            <div class="item-buttons">
              <button class="small-button" data-action="edit-item" data-id="${item.id}" data-order="${order.id}">Изменить</button>
              <button class="small-button" data-action="move-item" data-id="${item.id}" data-order="${order.id}">Перенести</button>
              <button class="small-button danger" data-action="delete-item" data-id="${item.id}">Удалить</button>
            </div>
          </div>`).join('') : '<div class="empty-item">В заказ пока не добавлены товары.</div>'}
      </div>
    </article>
  `).join('');
}

function renderInventory() {
  $('productCount').textContent = `${appState.products.length} позиций`;
  $('inventoryList').innerHTML = appState.products.map(p => {
    const percent = p.quantity ? Math.max(0, Math.min(100, p.available / p.quantity * 100)) : 0;
    const low = p.available <= Math.max(3, p.quantity * .15);
    return `
      <div class="inventory-row">
        <div class="inventory-name">${escapeHtml(p.name)}</div>
        <div class="inventory-numbers">
          <span>На складе: <strong>${p.quantity}</strong></span>
          <span>Доступно: <strong>${p.available}</strong> / резерв ${p.reserved}</span>
        </div>
        <div class="stock-bar"><div class="stock-fill ${low ? 'low' : ''}" style="width:${percent}%"></div></div>
      </div>`;
  }).join('');
}

function openModal(id) { $(id).classList.remove('hidden'); }
function closeModal(id) { $(id).classList.add('hidden'); }

document.addEventListener('click', async (event) => {
  const close = event.target.closest('[data-close]');
  if (close) return closeModal(close.dataset.close);

  const button = event.target.closest('[data-action]');
  if (!button) return;
  const { action, id, order } = button.dataset;

  try {
    if (action === 'edit-order') {
      const item = appState.orders.find(o => o.id === id);
      $('orderModalTitle').textContent = 'Редактировать заказ';
      $('orderId').value = item.id;
      $('customerName').value = item.customerName;
      $('orderDate').value = item.orderDate;
      $('orderDate').min = appState.currentDate;
      openModal('orderModal');
    }
    if (action === 'delete-order') {
      if (!confirm('Удалить заказ и все его позиции?')) return;
      await api(`/api/orders/${id}`, { method: 'DELETE' });
      await refresh(); notify('Заказ удалён.');
    }
    if (action === 'add-item') openItemModal(id);
    if (action === 'edit-item') openItemModal(order, id);
    if (action === 'delete-item') {
      if (!confirm('Удалить позицию заказа?')) return;
      await api(`/api/items/${id}`, { method: 'DELETE' });
      await refresh(); notify('Позиция удалена, резерв товара освобождён.');
    }
    if (action === 'move-item') openMoveModal(id, order);
  } catch (e) { notify(e.message, true); }
});

$('addOrderBtn').addEventListener('click', () => {
  $('orderModalTitle').textContent = 'Новый заказ';
  $('orderId').value = '';
  $('orderForm').reset();
  $('orderDate').min = appState.currentDate;
  $('orderDate').value = appState.currentDate;
  openModal('orderModal');
});

$('orderForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = $('orderId').value;
  const body = { customerName: $('customerName').value, orderDate: $('orderDate').value };
  try {
    await api(id ? `/api/orders/${id}` : '/api/orders', {
      method: id ? 'PUT' : 'POST', body: JSON.stringify(body)
    });
    closeModal('orderModal'); await refresh();
    notify(id ? 'Изменения заказа сохранены.' : 'Заказ создан.');
  } catch (e) { notify(e.message, true); }
});

function openItemModal(orderId, itemId = '') {
  $('itemForm').reset();
  $('itemId').value = itemId;
  $('itemOrderId').value = orderId;
  $('itemModalTitle').textContent = itemId ? 'Изменить позицию' : 'Добавить позицию';
  const order = appState.orders.find(o => o.id === orderId);
  const item = itemId ? order.items.find(i => i.id === itemId) : null;
  $('itemProduct').innerHTML = appState.products.map(p =>
    `<option value="${p.id}">${escapeHtml(p.name)} — доступно ${p.available}</option>`
  ).join('');
  if (item) {
    $('itemProduct').value = item.productId;
    $('itemQuantity').value = item.quantity;
  }
  updateAvailableHint();
  openModal('itemModal');
}

function updateAvailableHint() {
  const product = appState.products.find(p => p.id === $('itemProduct').value);
  if (!product) return;
  const itemId = $('itemId').value;
  let available = product.available;
  if (itemId) {
    const old = appState.orders.flatMap(o => o.items).find(i => i.id === itemId);
    if (old && old.productId === product.id) available += old.quantity;
  }
  $('availableHint').textContent = `Доступно для заказа: ${available} шт.`;
}
$('itemProduct').addEventListener('change', updateAvailableHint);

$('itemForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = $('itemId').value;
  const body = {
    productId: $('itemProduct').value,
    quantity: Number($('itemQuantity').value)
  };
  try {
    await api(id ? `/api/items/${id}` : `/api/orders/${$('itemOrderId').value}/items`, {
      method: id ? 'PUT' : 'POST', body: JSON.stringify(body)
    });
    closeModal('itemModal'); await refresh(); notify('Позиция сохранена.');
  } catch (e) { notify(e.message, true); }
});

function openMoveModal(itemId, sourceOrderId) {
  $('moveItemId').value = itemId;
  const targets = appState.orders.filter(o => o.id !== sourceOrderId);
  $('targetOrder').innerHTML = targets.map(o =>
    `<option value="${o.id}">${escapeHtml(o.customerName)} · ${formatDate(o.orderDate)}</option>`
  ).join('');
  if (!targets.length) return notify('Нет другого заказа, в который можно перенести позицию.', true);
  openModal('moveModal');
}

$('moveForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api(`/api/items/${$('moveItemId').value}/move`, {
      method: 'PATCH', body: JSON.stringify({ targetOrderId: $('targetOrder').value })
    });
    closeModal('moveModal'); await refresh(); notify('Позиция перенесена.');
  } catch (e) { notify(e.message, true); }
});

$('advanceDayBtn').addEventListener('click', async () => {
  const dayOrders = appState.orders.filter(o => o.orderDate === appState.currentDate).length;
  const message = `Перейти к следующему дню?\n\nБудет отгружено заказов на текущую дату: ${dayOrders}.\nИх товары будут списаны со склада, затем поступят новые партии.`;
  if (!confirm(message)) return;
  try {
    const result = await api('/api/advance-day', { method: 'POST' });
    await refresh();
    notify(`Дата изменена. Отгружено заказов: ${result.shippedOrders}. Новых поступлений: ${result.arrivals.length}.`);
  } catch (e) { notify(e.message, true); }
});

refresh().catch(e => notify(e.message, true));
