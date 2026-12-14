'use strict';

// Multimedia social: a feed of posts that each carry a caption and a photo
// or a YouTube link. The server stores only http(s) photo links and an
// 11-character YouTube id, and embeds video through youtube-nocookie.com.
module.exports = {
  id: 'multimedia',
  label: 'Multimedia social',
  summary: 'A feed of photos and videos people post and like.',
  tables: ['posts', 'post_likes'],
  routeNames: ['/api/posts', '/api/posts/:id/like'],
  readme: {
    demo: 'demo stores posts and likes in `posts` and `post_likes` tables',
    routes: 'example routes (`/api/posts`, `/api/posts/:id/like`) read and write through a real Express server',
    claude: 'the Feed example (the demo markup in `public/index.html`, the `/api/posts` routes and the `posts` and `post_likes` table bootstrap in `server.js`)',
  },
  hero: 'This one starts as a feed of photos and videos. Tap the <strong class="text-violet-300 font-semibold">Homeroom icon</strong> in the header and choose <strong class="text-violet-300 font-semibold">Start a new change</strong> to make it your real app.',

  page: `    <section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <h3 class="text-base font-semibold text-zinc-100">Feed</h3>
      <div class="flex flex-col gap-2">
        <input id="post-caption" maxlength="280" aria-label="Say something about it" placeholder="Say something about it"
               class="rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500">
        <div class="flex gap-2">
          <input id="post-media" maxlength="500" aria-label="Photo link or YouTube link" placeholder="Photo link or YouTube link"
                 class="flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500">
          <button id="post-add" class="rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Post</button>
        </div>
      </div>
      <ul id="post-list" class="flex flex-col gap-4"></ul>
      <p id="post-empty" class="text-center text-sm text-zinc-600">No posts yet. Share the first one.</p>
    </section>`,

  script: `    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const jsonHeaders = { 'Content-Type': 'application/json', ...headers };

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    }

    function likeWord(n) {
      return n + (n === 1 ? ' like' : ' likes');
    }

    async function loadPosts() {
      const res = await fetch('/api/posts', { headers });
      if (!res.ok) return;
      const { posts } = await res.json();
      const list = document.getElementById('post-list');
      list.replaceChildren();
      for (const post of posts) {
        const card = el('li', 'rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 flex flex-col gap-2');
        card.append(el('p', 'text-xs text-zinc-500', 'Posted by @' + post.author));
        if (post.caption) card.append(el('p', 'text-sm text-zinc-100 whitespace-pre-wrap', post.caption));
        if (post.media_kind === 'photo') {
          const img = el('img', 'w-full rounded-md object-cover');
          img.src = post.media_url;
          img.alt = '';
          img.loading = 'lazy';
          card.append(img);
        } else if (post.media_kind === 'youtube') {
          const frame = el('iframe', 'w-full aspect-video rounded-md');
          frame.src = 'https://www.youtube-nocookie.com/embed/' + post.media_url;
          frame.title = 'Video';
          frame.allow = 'encrypted-media; picture-in-picture; fullscreen';
          card.append(frame);
        }
        const foot = el('div', 'flex items-center gap-2');
        const like = el('button', 'rounded-md bg-zinc-800 px-2.5 py-1 text-xs font-semibold text-zinc-200 hover:bg-zinc-700',
          post.liked ? 'Liked' : 'Like');
        like.addEventListener('click', async () => {
          try {
            const r = await fetch('/api/posts/' + post.id + '/like', { method: 'POST', headers: jsonHeaders });
            if (r.ok) loadPosts();
          } catch {}
        });
        foot.append(like, el('span', 'text-xs text-zinc-500', likeWord(post.likes)));
        card.append(foot);
        list.append(card);
      }
      document.getElementById('post-empty').classList.toggle('hidden', posts.length > 0);
    }

    async function addPost() {
      const caption = document.getElementById('post-caption');
      const media = document.getElementById('post-media');
      const body = { caption: caption.value.trim(), media: media.value.trim() };
      if (!body.caption && !body.media) return;
      try {
        const res = await fetch('/api/posts', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) });
        if (res.ok) {
          caption.value = '';
          media.value = '';
          loadPosts();
        }
      } catch {}
    }

    document.getElementById('post-add').addEventListener('click', addPost);
    loadPosts();`,

  routes: `// The feed, newest first, with like counts and whether the caller liked it.
app.get('/api/posts', async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT p.id, p.caption, p.media_kind, p.media_url, p.author, p.created_at,' +
      ' (SELECT COUNT(*)::int FROM post_likes l WHERE l.post_id = p.id) AS likes,' +
      ' EXISTS (SELECT 1 FROM post_likes l WHERE l.post_id = p.id AND l.username = $1) AS liked' +
      ' FROM posts p ORDER BY p.created_at DESC, p.id DESC LIMIT 100',
      [req.user.username]
    );
    res.json({ posts: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The 11-character id of a YouTube link, or null for anything else.
function youtubeId(raw) {
  let url;
  try { url = new URL(raw); } catch { return null; }
  const host = url.hostname.replace(/^(www\\.|m\\.)/, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else if (url.pathname.startsWith('/embed/') || url.pathname.startsWith('/shorts/')) id = url.pathname.split('/')[2];
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

// A post: a caption, a photo link or a YouTube link (at least one).
app.post('/api/posts', async (req, res) => {
  const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
  const media = typeof req.body.media === 'string' ? req.body.media.trim() : '';
  if (caption.length > 280) return res.status(400).json({ error: 'Say it in 280 characters or fewer.' });
  if (media.length > 500) return res.status(400).json({ error: 'That link is too long.' });
  if (!caption && !media) return res.status(400).json({ error: 'Add a caption or a link.' });
  let mediaKind = null;
  let mediaUrl = null;
  if (media) {
    const video = youtubeId(media);
    if (video) { mediaKind = 'youtube'; mediaUrl = video; }
    else if (/^https?:\\/\\//i.test(media)) { mediaKind = 'photo'; mediaUrl = media; }
    else return res.status(400).json({ error: 'The link must be a photo or a YouTube link.' });
  }
  try {
    const { rows } = await pool.query(
      'INSERT INTO posts (caption, media_kind, media_url, author) VALUES ($1, $2, $3, $4) RETURNING id',
      [caption || null, mediaKind, mediaUrl, req.user.username]
    );
    res.json({ id: rows[0].id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Like or unlike: one row per person per post.
app.post('/api/posts/:id/like', async (req, res) => {
  try {
    const removed = await pool.query(
      'DELETE FROM post_likes WHERE post_id = $1 AND username = $2 RETURNING post_id',
      [req.params.id, req.user.username]
    );
    if (!removed.rowCount) {
      await pool.query(
        'INSERT INTO post_likes (post_id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [req.params.id, req.user.username]
      );
    }
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS likes FROM post_likes WHERE post_id = $1', [req.params.id]
    );
    res.json({ likes: rows[0].likes, liked: !removed.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`,

  ensureSql: `    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      caption VARCHAR(280),
      media_kind VARCHAR(10),
      media_url VARCHAR(500),
      author VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS post_likes (
      post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
      username VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (post_id, username)
    )`,
};
