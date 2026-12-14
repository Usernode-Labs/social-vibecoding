(function () {
  const params = new URLSearchParams(window.location.search);
  const token = params.get('token') || '';
  const tokenHeaders = token ? { 'x-usernode-token': token } : {};

  async function api(path, options) {
    const opts = Object.assign({ method: 'GET' }, options || {});
    const headers = Object.assign({}, tokenHeaders, opts.headers || {});
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, Object.assign({}, opts, { headers: headers }));
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON error */ }
    if (!res.ok) {
      const message = data && data.error ? data.error : 'Something went wrong. Try again.';
      throw new Error(message);
    }
    return data || {};
  }

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  const list = document.getElementById('goals-list');
  const empty = document.getElementById('goals-empty');
  const errorEl = document.getElementById('goal-error');
  const form = document.getElementById('goal-form');
  const titleInput = document.getElementById('goal-title');

  let me = null;
  let goals = [];
  let openCheckin = null;

  function showError(message) {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  }

  function render() {
    list.textContent = '';
    empty.classList.toggle('hidden', goals.length > 0);

    goals.forEach(function (goal) {
      const card = make('li', 'rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 flex flex-col gap-3');

      const head = make('div', 'flex items-start justify-between gap-3');
      head.appendChild(make('h2', 'text-base font-semibold break-words', goal.title));
      if (goal.status === 'done') {
        head.appendChild(make('span', 'shrink-0 rounded-full bg-violet-600/20 px-2.5 py-0.5 text-xs font-semibold text-violet-300', 'Done'));
      } else {
        head.appendChild(make('span', 'shrink-0 text-xs font-medium tabular-nums text-zinc-400', goal.progress + '%'));
      }
      card.appendChild(head);

      const metaParts = ['By ' + goal.created_by_name];
      if (goal.claimed_by_name) metaParts.push('Owned by ' + goal.claimed_by_name);
      else if (goal.status !== 'done') metaParts.push('Open');
      card.appendChild(make('p', 'text-xs text-zinc-400', metaParts.join(' · ')));

      const bar = make('div', 'h-2 w-full overflow-hidden rounded-full bg-zinc-800');
      const fill = make('div', 'h-full rounded-full bg-violet-500');
      fill.style.width = Math.max(0, Math.min(100, Number(goal.progress) || 0)) + '%';
      bar.appendChild(fill);
      card.appendChild(bar);

      if (goal.latest_checkin && goal.latest_checkin.note) {
        card.appendChild(make('p', 'text-sm text-zinc-300 break-words',
          'Latest: ' + goal.latest_checkin.note + ' — ' + goal.latest_checkin.username));
      }

      const actions = make('div', 'flex flex-wrap items-center gap-2');
      if (goal.status !== 'done' && !goal.claimed_by) {
        const claim = make('button', 'rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-500 active:scale-95 transition-all', 'Claim');
        claim.type = 'button';
        claim.addEventListener('click', async function () {
          showError('');
          try {
            await api('/api/goals/' + goal.id + '/claim', { method: 'POST' });
            await load();
          } catch (err) { showError(err.message); }
        });
        actions.appendChild(claim);
      }
      if (goal.status !== 'done' && me && goal.claimed_by === me.id) {
        const toggle = make('button', 'rounded-lg border border-zinc-700 px-3 py-1.5 text-sm font-semibold text-zinc-100 hover:border-zinc-500 active:scale-95 transition-all',
          openCheckin === goal.id ? 'Close check-in' : 'Check in');
        toggle.type = 'button';
        toggle.addEventListener('click', function () {
          openCheckin = openCheckin === goal.id ? null : goal.id;
          render();
        });
        actions.appendChild(toggle);
      }
      if (actions.childNodes.length) card.appendChild(actions);

      if (goal.status !== 'done' && me && goal.claimed_by === me.id && openCheckin === goal.id) {
        const checkinForm = make('form', 'flex flex-col gap-2 border-t border-zinc-800 pt-3');

        const noteLabel = make('label', 'text-xs font-medium text-zinc-400', 'Note');
        noteLabel.htmlFor = 'note-' + goal.id;
        const noteInput = make('input', 'w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500 focus:border-violet-500 focus:outline-none');
        noteInput.id = 'note-' + goal.id;
        noteInput.type = 'text';
        noteInput.maxLength = 280;
        noteInput.placeholder = 'What changed?';

        const progressLabel = make('label', 'text-xs font-medium text-zinc-400', 'Progress');
        progressLabel.htmlFor = 'progress-' + goal.id;
        const progressInput = make('input', 'w-24 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 focus:border-violet-500 focus:outline-none');
        progressInput.id = 'progress-' + goal.id;
        progressInput.type = 'number';
        progressInput.min = '0';
        progressInput.max = '100';
        progressInput.value = String(goal.progress);

        const save = make('button', 'self-start rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-500 active:scale-95 transition-all', 'Save check-in');
        save.type = 'submit';

        checkinForm.appendChild(noteLabel);
        checkinForm.appendChild(noteInput);
        checkinForm.appendChild(progressLabel);
        checkinForm.appendChild(progressInput);
        checkinForm.appendChild(save);
        checkinForm.addEventListener('submit', async function (event) {
          event.preventDefault();
          showError('');
          try {
            await api('/api/goals/' + goal.id + '/checkins', {
              method: 'POST',
              body: JSON.stringify({ note: noteInput.value, progress: Number(progressInput.value) }),
            });
            openCheckin = null;
            await load();
          } catch (err) { showError(err.message); }
        });
        card.appendChild(checkinForm);
      }

      list.appendChild(card);
    });
  }

  async function load() {
    try {
      const data = await api('/api/goals');
      goals = Array.isArray(data.goals) ? data.goals : [];
      me = data.me || null;
      render();
    } catch (err) {
      showError(err.message);
    }
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    showError('');
    try {
      await api('/api/goals', { method: 'POST', body: JSON.stringify({ title: titleInput.value }) });
      titleInput.value = '';
      await load();
    } catch (err) { showError(err.message); }
  });

  load();
})();
