// The grocery lists of a community. Everything goes through window.homeroom,
// the SDK the platform's bridge gives a page on this framework: no server of
// the app's own.
//
//   lists        shared: any member starts, renames or removes one
//   items        shared: any member adds, checks off or removes one
//   aisles       read by members, kept by the community's admins
//   staples      a person's own usual items, seen by nobody else
//   suggestions  kept by the `suggest` function only
//
// Two functions do what one row's rule cannot: clearChecked (every checked
// item of a list, at once) and suggest (what the list may still need).

const lists = homeroom.table('lists');
const items = homeroom.table('items');
const aisles = homeroom.table('aisles');
const staples = homeroom.table('staples');
const count = new Intl.NumberFormat();

const $ = (id) => document.getElementById(id);
let me = null;
let current = null;       // the id of the list shown
let aisleRows = [];
let stopItems = null;

function plural(n, one, other) {
  return `${count.format(n)} ${n === 1 ? one : other}`;
}

function showError(id, err, fallback) {
  const el = $(id);
  el.textContent = err && err.code === 'join_required' ? 'Join this community to change its lists.' : fallback;
  el.hidden = false;
}

// ── Lists ──────────────────────────────────────────────────────────────

function drawLists(rows) {
  const picker = $('list-picker');
  picker.replaceChildren(...rows.map((l) => {
    const o = document.createElement('option');
    o.value = String(l.id);
    o.textContent = l.name;
    return o;
  }));
  picker.hidden = rows.length === 0;
  if (!rows.some((l) => l.id === current)) {
    current = rows.length ? rows[0].id : null;
    watchItems();
  }
  if (current != null) picker.value = String(current);
  $('items-section').hidden = current == null;
}

$('list-picker').addEventListener('change', (e) => {
  current = Number(e.target.value);
  watchItems();
});

$('new-list').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('new-list-name');
  const name = input.value.trim();
  if (!name) return;
  $('list-error').hidden = true;
  try {
    const made = await lists.create({ name });
    input.value = '';
    current = made.id;
    watchItems();
  } catch (err) {
    showError('list-error', err, 'The list was not started. Try again.');
  }
});

// ── Items ──────────────────────────────────────────────────────────────

function showItems(state) {
  $('items-loading').hidden = state !== 'loading';
  $('items').hidden = state !== 'rows';
  $('items-empty').hidden = state !== 'empty';
  $('items-error').hidden = state !== 'error';
}

function aisleName(id) {
  const a = aisleRows.find((r) => r.id === id);
  return a ? a.name : '';
}

function itemRow(item) {
  const li = document.createElement('li');
  li.className = 'list-row';
  li.dataset.item = String(item.id);
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.className = 'h-5 w-5';
  box.checked = item.done;
  box.setAttribute('aria-label', `${item.title} is in the basket`);
  box.addEventListener('change', async () => {
    box.disabled = true;
    try { await items.update(item.id, { done: box.checked }); } catch { box.checked = !box.checked; }
    box.disabled = false;
  });
  const text = document.createElement('div');
  text.className = 'flex min-w-0 flex-1 flex-col';
  const title = document.createElement('p');
  title.className = item.done ? 'text-body break-words text-muted line-through' : 'text-body break-words';
  title.textContent = item.title;
  text.append(title);
  const detail = [item.quantity, aisleName(item.aisle)].filter(Boolean).join(' · ');
  if (detail) {
    const p = document.createElement('p');
    p.className = 'text-small text-muted';
    p.textContent = detail;
    text.append(p);
  }
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'btn-secondary';
  del.textContent = 'Remove';
  del.addEventListener('click', async () => {
    del.disabled = true;
    try { await items.remove(item.id); } catch { del.disabled = false; }
  });
  li.append(box, text, del);
  return li;
}

function drawItems(rows) {
  $('items').replaceChildren(...rows.map(itemRow));
  showItems(rows.length ? 'rows' : 'empty');
  const done = rows.filter((r) => r.done).length;
  $('summary').textContent = rows.length
    ? `${plural(rows.length, 'item', 'items')}, ${count.format(done)} in the basket`
    : '';
  $('clear-checked').disabled = done === 0;
}

function watchItems() {
  if (stopItems) stopItems();
  stopItems = null;
  $('suggestions').hidden = true;
  if (current == null) return;
  showItems('loading');
  stopItems = items.live({ where: { list: current }, order: ['done', 'created_at'], limit: 200 }, drawItems, () => showItems('error'));
}

$('retry').addEventListener('click', watchItems);

$('add-item').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('item-title').value.trim();
  if (!title || current == null) return;
  const quantity = $('item-quantity').value.trim();
  const aisle = $('item-aisle').value;
  const button = e.target.querySelector('button[type="submit"]');
  button.disabled = true;
  $('item-error').hidden = true;
  try {
    await items.create({ list: current, title, ...(quantity ? { quantity } : {}), ...(aisle ? { aisle: Number(aisle) } : {}) });
    $('item-title').value = '';
    $('item-quantity').value = '';
  } catch (err) {
    showError('item-error', err, 'The item was not added. Try again.');
  } finally {
    button.disabled = false;
  }
});

$('clear-checked').addEventListener('click', async () => {
  const button = $('clear-checked');
  button.disabled = true;
  try {
    const { cleared } = await homeroom.call('clearChecked', { list: current });
    $('summary').textContent = `Cleared ${plural(cleared, 'item', 'items')}`;
  } catch (err) {
    showError('item-error', err, 'The checked items were not cleared. Try again.');
    button.disabled = false;
  }
});

$('suggest').addEventListener('click', async () => {
  const button = $('suggest');
  const box = $('suggestions');
  button.disabled = true;
  try {
    const { titles } = await homeroom.call('suggest', { list: current });
    box.replaceChildren(...titles.map((t) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'btn-secondary';
      chip.dataset.suggestion = t;
      chip.textContent = `+ ${t}`;
      chip.addEventListener('click', async () => {
        chip.disabled = true;
        try { await items.create({ list: current, title: t }); chip.remove(); } catch { chip.disabled = false; }
      });
      return chip;
    }));
    if (!titles.length) box.textContent = 'No suggestions yet: they come from what the community adds to its lists.';
    box.hidden = false;
  } catch (err) {
    showError('item-error', err, 'No suggestions came back. Try again.');
  } finally {
    button.disabled = false;
  }
});

// ── Aisles (admins keep them) ─────────────────────────────────────────

function drawAisles(rows) {
  aisleRows = rows;
  const select = $('item-aisle');
  const chosen = select.value;
  const any = document.createElement('option');
  any.value = '';
  any.textContent = 'Any aisle';
  select.replaceChildren(any, ...rows.map((a) => {
    const o = document.createElement('option');
    o.value = String(a.id);
    o.textContent = a.name;
    return o;
  }));
  select.value = rows.some((a) => String(a.id) === chosen) ? chosen : '';
  if (me && me.role === 'admin') {
    $('aisles').replaceChildren(...rows.map((a) => {
      const li = document.createElement('li');
      li.className = 'list-row';
      li.dataset.aisle = String(a.id);
      const name = document.createElement('p');
      name.className = 'text-body flex-1';
      name.textContent = a.name;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn-secondary';
      del.textContent = 'Remove';
      del.addEventListener('click', () => aisles.remove(a.id).catch(() => {}));
      li.append(name, del);
      return li;
    }));
  }
}

$('new-aisle').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('aisle-name').value.trim();
  if (!name) return;
  try { await aisles.create({ name }); $('aisle-name').value = ''; } catch { /* a duplicate name is refused */ }
});

// ── My usual items (private) ───────────────────────────────────────────

function drawStaples(rows) {
  $('staples').replaceChildren(...rows.map((s) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'btn-secondary';
    chip.dataset.staple = String(s.id);
    chip.textContent = `+ ${s.title}`;
    chip.title = 'Add to the list shown';
    chip.addEventListener('click', async () => {
      if (current == null) return;
      chip.disabled = true;
      try { await items.create({ list: current, title: s.title }); } finally { chip.disabled = false; }
    });
    return chip;
  }));
}

$('new-staple').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = $('staple-title').value.trim();
  if (!title) return;
  try { await staples.create({ title }); $('staple-title').value = ''; } catch { /* already kept */ }
});

// ── Start ─────────────────────────────────────────────────────────────

homeroom.me().then((who) => {
  me = who;
  const member = !!who && (who.role === 'member' || who.role === 'admin');
  $('join-note').hidden = member;
  $('lists-section').hidden = !member;
  $('staples-section').hidden = !member;
  $('aisles-section').hidden = !(who && who.role === 'admin');
  if (!member) return;
  lists.live({ order: 'name', limit: 200 }, drawLists, () => showError('list-error', null, 'The lists did not load.'));
  aisles.live({ order: ['position', 'name'], limit: 200 }, drawAisles);
  staples.live({ order: 'title', limit: 200 }, drawStaples);
}, () => {
  $('join-note').hidden = false;
});
