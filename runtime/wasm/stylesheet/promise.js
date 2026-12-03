'use strict';
// Promise, microtasks and timers for a plugin with no event loop (as
// guest/runtime.js does for apps): callbacks run from a job queue that
// runJobs() drains. Async functions are lowered to generators over this
// Promise by the bundle (esbuild, --supported:async-await=false). Timers
// fire, earliest first, only when no job is left; time does not pass.

let jobs = [];
let at = 0;
const timers = [];
let timerSeq = 0;

function queueJob(fn) { jobs.push(fn); }

const PENDING = 0, FULFILLED = 1, REJECTED = 2;
class P {
  constructor(executor) {
    if (typeof executor !== 'function') throw new TypeError('Promise resolver is not a function');
    this._s = PENDING; this._v = undefined; this._cbs = [];
    let done = false;
    const resolve = (v) => { if (!done) { done = true; adopt(this, v); } };
    const reject = (e) => { if (!done) { done = true; settle(this, REJECTED, e); } };
    try { executor(resolve, reject); } catch (e) { reject(e); }
  }
  then(onFulfilled, onRejected) {
    return new P((resolve, reject) => {
      const run = () => {
        const cb = this._s === FULFILLED ? onFulfilled : onRejected;
        if (typeof cb !== 'function') { (this._s === FULFILLED ? resolve : reject)(this._v); return; }
        let r;
        try { r = cb(this._v); } catch (e) { reject(e); return; }
        resolve(r);
      };
      if (this._s === PENDING) this._cbs.push(run); else queueJob(run);
    });
  }
  catch(onRejected) { return this.then(undefined, onRejected); }
  finally(f) {
    if (typeof f !== 'function') return this.then(f, f);
    return this.then((v) => P.resolve(f()).then(() => v), (e) => P.resolve(f()).then(() => { throw e; }));
  }
  static resolve(v) { return v instanceof P ? v : new P((r) => r(v)); }
  static reject(e) { return new P((_, r) => r(e)); }
  static all(items) {
    return new P((resolve, reject) => {
      const list = Array.from(items);
      const out = new Array(list.length);
      let left = list.length;
      if (!left) { resolve(out); return; }
      list.forEach((x, i) => P.resolve(x).then((v) => { out[i] = v; if (--left === 0) resolve(out); }, reject));
    });
  }
  static allSettled(items) {
    return P.all(Array.from(items).map((x) => P.resolve(x).then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }))));
  }
  static race(items) { return new P((resolve, reject) => { for (const x of items) P.resolve(x).then(resolve, reject); }); }
  static any(items) {
    return new P((resolve, reject) => {
      const list = Array.from(items);
      const errors = new Array(list.length);
      let left = list.length;
      if (!left) { reject(new AggregateError([], 'All promises were rejected')); return; }
      list.forEach((x, i) => P.resolve(x).then(resolve, (e) => { errors[i] = e; if (--left === 0) reject(new AggregateError(errors, 'All promises were rejected')); }));
    });
  }
}
Object.defineProperty(P.prototype, Symbol.toStringTag, { value: 'Promise' });

function adopt(p, v) {
  if (v === p) { settle(p, REJECTED, new TypeError('A promise cannot resolve to itself')); return; }
  if (v && (typeof v === 'object' || typeof v === 'function')) {
    let then;
    try { then = v.then; } catch (e) { settle(p, REJECTED, e); return; }
    if (typeof then === 'function') {
      let called = false;
      queueJob(() => {
        try {
          then.call(v, (x) => { if (!called) { called = true; adopt(p, x); } }, (e) => { if (!called) { called = true; settle(p, REJECTED, e); } });
        } catch (e) { if (!called) { called = true; settle(p, REJECTED, e); } }
      });
      return;
    }
  }
  settle(p, FULFILLED, v);
}

function settle(p, s, v) {
  if (p._s !== PENDING) return;
  p._s = s; p._v = v;
  const cbs = p._cbs;
  p._cbs = [];
  for (const cb of cbs) queueJob(cb);
}

function addTimer(fn, ms, args) {
  const t = { id: ++timerSeq, at: Math.max(0, Number(ms) || 0), seq: timerSeq, fn, args };
  timers.push(t);
  return t.id;
}
function clearTimer(id) {
  const i = timers.findIndex((t) => t.id === id);
  if (i >= 0) timers.splice(i, 1);
}

/** Runs every job, then the earliest timer, until neither is left. */
function runJobs() {
  for (;;) {
    while (at < jobs.length) {
      const fn = jobs[at++];
      fn();
      if (at > 4096) { jobs = jobs.slice(at); at = 0; }
    }
    jobs = []; at = 0;
    if (!timers.length) return;
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const t = timers.shift();
    t.fn(...t.args);
  }
}

globalThis.Promise = P;
globalThis.queueMicrotask = (fn) => queueJob(fn);
globalThis.setTimeout = (fn, ms, ...args) => addTimer(fn, ms, args);
globalThis.clearTimeout = clearTimer;
globalThis.setImmediate = (fn, ...args) => addTimer(fn, 0, args);
globalThis.clearImmediate = clearTimer;
globalThis.setInterval = () => 0; // nothing here repeats; time does not pass
globalThis.clearInterval = () => {};

module.exports = { runJobs };
