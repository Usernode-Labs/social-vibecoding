'use strict';

const byId = id => document.getElementById(id);
const items = window.homeroom.table('items');
const form = byId('add-item');
const input = byId('title');
const error = byId('error');
const more = byId('more');
let stop;
let pages = 1;
let generation = 0;

function showError(e) { error.textContent = e.message || 'Could not update the checklist.'; }

function itemRow(item) {
  const li = document.createElement('li');
  const label = document.createElement('label');
  label.className = 'list-row flex items-center gap-3';
  const check = document.createElement('input');
  check.type = 'checkbox';
  check.checked = item.checked;
  check.onchange = async () => {
    check.disabled = true;
    error.textContent = '';
    try {
      await items.update(item.id, { checked: check.checked });
    } catch (e) {
      check.checked = item.checked;
      showError(e);
    } finally { check.disabled = false; }
  };
  const title = document.createElement('span');
  title.className = item.checked ? 'text-muted line-through' : 'text-body';
  title.textContent = item.title;
  label.append(check, title);
  li.append(label);
  return li;
}

function watch() {
  stop?.();
  stop = items.live({ order: 'id', limit: 50 }, async (rows, page) => {
    const run = ++generation;
    try {
      const visible = [...rows];
      for (let i = 1; i < pages && page.next; i++) {
        page = await items.list({ order: 'id', limit: 50, cursor: page.next });
        if (run !== generation) return;
        visible.push(...page.rows);
      }
      byId('items').replaceChildren(...visible.map(itemRow));
      byId('status').textContent = visible.length ? '' : 'No items yet.';
      more.hidden = !page.next;
    } catch (e) { if (run === generation) showError(e); }
  }, showError);
}

more.onclick = () => { generation++; pages++; watch(); };
form.onsubmit = async event => {
  event.preventDefault();
  const title = input.value.trim();
  if (!title || form.querySelector('button').disabled) return;
  const button = form.querySelector('button');
  button.disabled = true;
  error.textContent = '';
  try {
    await items.create({ title });
    input.value = '';
    input.focus();
  } catch (e) { showError(e); }
  finally { button.disabled = false; }
};

window.homeroom.me().then(me => {
  if (me?.role === 'member' || me?.role === 'admin') {
    form.hidden = false;
    watch();
  } else {
    byId('status').textContent = 'Join this community to open its checklist.';
  }
}).catch(showError);
