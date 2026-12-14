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

  function isHttpUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  const list = document.getElementById('posts-list');
  const empty = document.getElementById('posts-empty');
  const errorEl = document.getElementById('post-error');
  const form = document.getElementById('post-form');
  const kindInput = document.getElementById('post-kind');
  const urlInput = document.getElementById('post-url');
  const captionInput = document.getElementById('post-caption');

  let posts = [];

  function showError(message) {
    errorEl.textContent = message || '';
    errorEl.classList.toggle('hidden', !message);
  }

  function likeButtonFor(post) {
    const button = make('button',
      post.liked
        ? 'rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-500 active:scale-95 transition-all'
        : 'rounded-lg border border-zinc-700 px-3 py-1.5 text-sm font-semibold text-zinc-100 hover:border-zinc-500 active:scale-95 transition-all',
      'Like');
    button.type = 'button';
    button.setAttribute('aria-pressed', post.liked ? 'true' : 'false');
    const count = make('span', 'ml-1.5 tabular-nums', String(post.like_count));
    button.appendChild(count);

    button.addEventListener('click', async function () {
      showError('');
      button.disabled = true;
      try {
        const data = await api('/api/posts/' + post.id + '/like', { method: 'POST' });
        post.liked = !!data.liked;
        post.like_count = Number(data.like_count) || 0;
        button.className = post.liked
          ? 'rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-500 active:scale-95 transition-all'
          : 'rounded-lg border border-zinc-700 px-3 py-1.5 text-sm font-semibold text-zinc-100 hover:border-zinc-500 active:scale-95 transition-all';
        button.setAttribute('aria-pressed', post.liked ? 'true' : 'false');
        count.textContent = String(post.like_count);
      } catch (err) {
        showError(err.message);
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  function mediaFor(post) {
    if (!isHttpUrl(post.url)) {
      return make('p', 'rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 text-sm text-zinc-400', 'This media could not load.');
    }
    let media;
    if (post.kind === 'image') {
      media = make('img', 'max-h-96 w-full rounded-lg border border-zinc-800 bg-zinc-950 object-contain');
      media.alt = post.caption || 'Photo posted by ' + post.username;
      media.loading = 'lazy';
    } else if (post.kind === 'audio') {
      media = make('audio', 'w-full');
      media.controls = true;
      media.preload = 'metadata';
    } else {
      media = make('video', 'max-h-96 w-full rounded-lg bg-black');
      media.controls = true;
      media.preload = 'metadata';
      media.playsInline = true;
    }
    media.addEventListener('error', function () {
      media.replaceWith(make('p', 'rounded-lg border border-zinc-800 bg-zinc-900/60 p-4 text-sm text-zinc-400', 'This media could not load.'));
    });
    media.src = post.url;
    return media;
  }

  function render() {
    list.textContent = '';
    empty.classList.toggle('hidden', posts.length > 0);

    posts.forEach(function (post) {
      const card = make('article', 'rounded-xl border border-zinc-800 bg-zinc-900/60 p-4 flex flex-col gap-3');

      const head = make('div', 'flex items-baseline justify-between gap-3');
      head.appendChild(make('p', 'text-sm font-semibold text-zinc-100', post.username));
      const kindLabel = post.kind === 'image' ? 'Photo' : post.kind === 'audio' ? 'Audio' : 'Video';
      head.appendChild(make('span', 'text-xs text-zinc-500', kindLabel));
      card.appendChild(head);

      if (post.caption) {
        card.appendChild(make('p', 'text-sm text-zinc-300 break-words', post.caption));
      }

      card.appendChild(mediaFor(post));
      card.appendChild(likeButtonFor(post));
      list.appendChild(card);
    });
  }

  async function load() {
    try {
      const data = await api('/api/posts');
      posts = Array.isArray(data.posts) ? data.posts : [];
      render();
    } catch (err) {
      showError(err.message);
    }
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    showError('');
    const url = urlInput.value.trim();
    if (!isHttpUrl(url)) {
      showError('Enter a public link starting with http:// or https://.');
      return;
    }
    try {
      await api('/api/posts', {
        method: 'POST',
        body: JSON.stringify({ kind: kindInput.value, url: url, caption: captionInput.value }),
      });
      urlInput.value = '';
      captionInput.value = '';
      await load();
    } catch (err) {
      showError(err.message);
    }
  });

  load();
})();
