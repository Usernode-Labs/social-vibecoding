'use strict';

// Multimedia social app starter: a shared feed of linked pictures, videos and
// audio clips (issue #3521).

const indexExample = () => `<section class="rounded-xl border border-zinc-800 bg-zinc-900/60 p-5 flex flex-col gap-4">
      <div class="w-full flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-medium text-zinc-500">Try the example</h2>
        <span class="text-xs text-zinc-600">This example will be replaced</span>
      </div>

      <form id="post-form" class="flex flex-col gap-3">
        <input id="post-caption" type="text" maxlength="280" placeholder="Caption" aria-label="Caption" class="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600">
        <input id="post-url" type="url" maxlength="1000" placeholder="Media link" aria-label="Media link" class="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600">
        <div class="flex gap-2">
          <select id="post-kind" aria-label="Media kind" class="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100">
            <option value="image">Image</option>
            <option value="video">Video</option>
            <option value="audio">Audio</option>
          </select>
          <button id="post-submit" type="submit" class="rounded-lg bg-violet-600 hover:bg-violet-500 px-4 py-2 text-sm font-semibold text-white">Post</button>
        </div>
        <p id="post-error" class="text-xs text-red-400" role="alert"></p>
      </form>

      <div id="post-feed" class="space-y-3"></div>
    </section>`;

const indexScript = () => `<script>
    const params = new URLSearchParams(window.location.search);
    const token = params.get('token') || '';
    const headers = token ? { 'x-usernode-token': token } : {};
    const feedEl = document.getElementById('post-feed');
    const formEl = document.getElementById('post-form');
    const captionEl = document.getElementById('post-caption');
    const urlEl = document.getElementById('post-url');
    const kindEl = document.getElementById('post-kind');
    const errorEl = document.getElementById('post-error');

    function render(posts) {
      feedEl.textContent = '';
      if (!posts.length) {
        const p = document.createElement('p');
        p.className = 'text-center text-zinc-600 text-sm';
        p.textContent = 'No posts yet. Share the first one.';
        feedEl.appendChild(p);
        return;
      }
      for (const post of posts) {
        const card = document.createElement('article');
        card.className = 'rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 flex flex-col gap-2';
        let media;
        if (post.kind === 'video') {
          const video = document.createElement('video');
          video.controls = true;
          video.className = 'w-full rounded-lg bg-black';
          video.referrerPolicy = 'no-referrer';
          video.src = post.media_url;
          media = video;
        } else if (post.kind === 'audio') {
          const audio = document.createElement('audio');
          audio.controls = true;
          audio.className = 'w-full';
          audio.referrerPolicy = 'no-referrer';
          audio.src = post.media_url;
          media = audio;
        } else {
          const img = document.createElement('img');
          img.alt = post.caption || 'Shared image';
          img.className = 'w-full h-auto max-h-80 object-contain rounded-lg bg-black';
          img.referrerPolicy = 'no-referrer';
          img.src = post.media_url;
          media = img;
        }
        const caption = document.createElement('p');
        caption.className = 'text-sm text-zinc-100';
        caption.textContent = post.caption;
        const who = document.createElement('p');
        who.className = 'text-xs text-zinc-500';
        who.textContent = 'Shared by @' + post.username;
        card.appendChild(media);
        card.appendChild(caption);
        card.appendChild(who);
        feedEl.appendChild(card);
      }
    }

    async function loadFeed() {
      try {
        const res = await fetch('/api/posts', { headers });
        if (!res.ok) return;
        const data = await res.json();
        render(data.posts || []);
      } catch {}
    }

    formEl.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.textContent = '';
      try {
        const res = await fetch('/api/posts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({
            caption: captionEl.value,
            mediaUrl: urlEl.value,
            kind: kindEl.value,
          }),
        });
        if (res.ok) {
          captionEl.value = '';
          urlEl.value = '';
          loadFeed();
        } else {
          let message = 'Could not share that post.';
          try {
            const data = await res.json();
            if (data && data.error) message = data.error;
          } catch {}
          errorEl.textContent = message;
        }
      } catch {
        errorEl.textContent = 'Network error. Try again.';
      }
    });

    loadFeed();
  </script>`;

const exampleRoutes = `// Shared media feed
app.get('/api/posts', async (_req, res) => {
  try {
    const { rows } = await pool.query(\`
      SELECT id, caption, media_url, kind, username, created_at
      FROM posts
      ORDER BY created_at DESC, id DESC
      LIMIT 50
    \`);
    res.json({ posts: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Share a linked picture, clip or audio file
app.post('/api/posts', async (req, res) => {
  try {
    const caption = typeof req.body.caption === 'string' ? req.body.caption.trim() : '';
    const mediaUrl = typeof req.body.mediaUrl === 'string' ? req.body.mediaUrl.trim() : '';
    const kind = req.body.kind;
    if (!caption || caption.length > 280) {
      return res.status(400).json({ error: 'Caption must be 1 to 280 characters' });
    }
    if (!mediaUrl || mediaUrl.length > 1000) {
      return res.status(400).json({ error: 'Media link must be 1 to 1000 characters' });
    }
    let parsedUrl = null;
    try { parsedUrl = new URL(mediaUrl); } catch {}
    if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
      return res.status(400).json({ error: 'Media link must be an http or https URL' });
    }
    if (kind !== 'image' && kind !== 'video' && kind !== 'audio') {
      return res.status(400).json({ error: 'Media kind must be image, video or audio' });
    }
    const { rows } = await pool.query(
      \`INSERT INTO posts (caption, media_url, kind, user_id, username)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, caption, media_url, kind, username, created_at\`,
      [caption, mediaUrl, kind, req.user.id, req.user.username]
    );
    res.status(201).json({ post: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});`;

const tableSql = `    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      caption TEXT NOT NULL,
      media_url TEXT NOT NULL,
      kind VARCHAR(8) NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
      user_id INTEGER NOT NULL,
      username VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`;

const readme = (appName) => `# ${appName}

> **Starter template** — this repo was scaffolded by Homeroom Social
> Vibecoding. Everything in it is placeholder example code until the
> app's first real feature is built.

The scaffold is a small working demo that proves the plumbing works:

- **Sign-in** — the server verifies the platform-issued user token
  (an RS256 JWT) on every request, so the app already knows who is
  using it. No accounts to build.
- **Database** — the app has its own private Postgres database; the
  shared media feed demo stores posts in a \`posts\` table.
- **Live API** — two example routes (\`GET /api/posts\` and
  \`POST /api/posts\`) read and write through a real Express server.
- **Styling** — Tailwind CSS, precompiled by \`npm run build\` during
  image creation with either Kubernetes/Paketo or standalone Docker.

## Replacing the template

Open the app on Homeroom, tap the Homeroom icon in the header, choose
**Start a new change**, and describe the app you want in plain English.
The template will be replaced with your real app. You can also run
Claude Code against this repo directly; start with \`CLAUDE.md\`, which
carries the app-specific notes and points at the platform rules.

Once the real app exists, rewrite this README to describe it.
`;

const claudeStarter = `The screen this app currently ships — the hero, the "What's already
working" card, and the shared media feed example (the demo markup in
\`public/index.html\`, the \`GET /api/posts\` and \`POST /api/posts\` routes,
and the \`posts\` table bootstrap in \`server.js\`) — is placeholder content
from the Homeroom starter template, not product intent.

When the user asks for their first real feature, REPLACE the template
screen rather than building alongside it:

- remove the \`usernode-starter-notice@1\` block in \`public/index.html\`
  (both sentinel comments and everything between them),
- remove or repurpose the "Try the example" card, its demo endpoints and
  the \`posts\` table as appropriate,
- rewrite \`README.md\` to describe the actual app.

Keep the \`usernode-dev-console@1\` forwarder \`<script>\` when rewriting the
HTML — that block is platform infrastructure, not template content.`;

module.exports = {
  indexExample,
  indexScript,
  exampleRoutes,
  tableSql,
  readme,
  claudeStarter,
};
