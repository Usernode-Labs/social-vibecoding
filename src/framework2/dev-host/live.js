'use strict';

// GET /_homeroom/v1/live on the dev host, as the table service's live.rs
// answers it (B7): a text/event-stream that says `retry: 3000` at once, a
// comment every 15 s, and `event: change` after a commit that changed one
// of the app's rows (at once, then at most every 100 ms while changes keep
// coming). The stream never says which rows: the page reads its lists again.

const RETRY = 'retry: 3000\n\n';
const CHANGE = 'event: change\ndata: {}\n\n';
const HEARTBEAT = ': keep-alive\n\n';

class Live {
  constructor({ every = 100, heartbeat = 15000, maxAge = 30 * 60 * 1000 } = {}) {
    this.every = every;
    this.heartbeatMs = heartbeat;
    this.maxAge = maxAge;
    this.streams = new Set();
    this.timer = null;
    this.pending = false;
    this.beat = null;
  }

  open(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.write(RETRY);
    const s = { res, until: Date.now() + this.maxAge };
    this.streams.add(s);
    const done = () => this.streams.delete(s);
    req.on('close', done);
    res.on('close', done);
    if (!this.beat) {
      this.beat = setInterval(() => {
        const now = Date.now();
        for (const x of this.streams) {
          if (now > x.until) { x.res.end(); this.streams.delete(x); } else x.res.write(HEARTBEAT);
        }
      }, this.heartbeatMs);
      this.beat.unref();
    }
  }

  /** A commit changed rows: tell every stream, at once or after the current 100 ms. */
  signal() {
    if (this.timer) { this.pending = true; return; }
    this.send();
    const tick = () => {
      if (this.pending) {
        this.pending = false;
        this.send();
        this.timer = setTimeout(tick, this.every);
      } else this.timer = null;
    };
    this.timer = setTimeout(tick, this.every);
  }

  send() {
    for (const s of this.streams) s.res.write(CHANGE);
  }

  get count() { return this.streams.size; }

  close() {
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearInterval(this.beat);
    this.timer = null;
    this.beat = null;
    for (const s of this.streams) s.res.end();
    this.streams.clear();
  }
}

module.exports = { Live, RETRY, CHANGE, HEARTBEAT };
