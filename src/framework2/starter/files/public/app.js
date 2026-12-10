// The notes page. Everything it reads and writes goes through
// window.homeroom, the SDK the platform's bridge gives a page on this
// framework: homeroom.table(name) for rows, homeroom.call(name, input) for a
// function, homeroom.me() for who is looking. There is no server of the
// app's own.
//
// Three rules this file follows (the conventions explain them):
//   - dates and numbers are formatted here, in the viewer's language, with
//     Intl; the rows carry ISO times and plain numbers;
//   - "today" is decided in SQL (functions/stats.js), in the zone sent from
//     here, never with JavaScript dates;
//   - rows are sorted by the table API's `order`, which sorts text with the
//     database's collation, never with Array.prototype.sort.

const notes = homeroom.table('notes');
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const count = new Intl.NumberFormat();

const $ = (id) => document.getElementById(id);
const form = $('note-form');
const body = $('note-body');
const order = $('note-order');
const list = $('notes');

let me = null;
let stopLive = null;

// Exactly one of the four states is shown at a time.
function show(state) {
  $('notes-loading').hidden = state !== 'loading';
  list.hidden = state !== 'rows';
  $('notes-empty').hidden = state !== 'empty';
  $('notes-error').hidden = state !== 'error';
}

function plural(n, one, other) {
  return `${count.format(n)} ${n === 1 ? one : other}`;
}

async function drawStats() {
  try {
    const s = await homeroom.call('stats', { zone });
    $('stats').textContent = `${plural(s.notes, 'note', 'notes')} from ${plural(s.people, 'person', 'people')}, ${count.format(s.today)} today`;
  } catch {
    // A guest or a visitor who has not joined may not call functions: the
    // line just stays empty for them.
    $('stats').textContent = '';
  }
}

function row(note) {
  const li = document.createElement('li');
  li.className = 'list-row';
  li.dataset.note = String(note.id);
  const text = document.createElement('div');
  text.className = 'flex min-w-0 flex-1 flex-col';
  const p = document.createElement('p');
  p.className = 'text-body break-words';
  p.textContent = note.body;
  const time = document.createElement('time');
  time.className = 'text-small text-muted';
  time.dateTime = note.created_at;
  time.textContent = when.format(new Date(note.created_at));
  text.append(p, time);
  li.append(text);
  // Who may delete is the table's rule (dapp.json: read "anyone", write
  // "owner"): its writer, or an admin. The button is shown to them, and the
  // database enforces the rule whatever the page shows.
  if (me && (note.owner_id === me.id || me.role === 'admin')) {
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn-secondary';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      del.disabled = true;
      try {
        await notes.remove(note.id);
      } catch {
        del.disabled = false;
      }
    });
    li.append(del);
  }
  return li;
}

function draw(rows) {
  list.replaceChildren(...rows.map(row));
  show(rows.length ? 'rows' : 'empty');
  drawStats();
}

// A live list: drawn now, and again whenever any row of the app changes.
function watch() {
  if (stopLive) stopLive();
  show('loading');
  stopLive = notes.live({ order: order.value, limit: 50 }, draw, () => show('error'));
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = body.value.trim();
  if (!text) return;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  $('form-error').hidden = true;
  try {
    await notes.create({ body: text });
    body.value = '';
  } catch (err) {
    $('form-error').textContent = err.code === 'join_required'
      ? 'Join this community to write notes.'
      : 'The note was not saved. Try again.';
    $('form-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});

order.addEventListener('change', watch);
$('retry').addEventListener('click', watch);

homeroom.me().then((who) => {
  me = who;
  form.hidden = !who;
  $('sign-in').hidden = !!who;
}, () => {
  form.hidden = true;
}).finally(watch);
