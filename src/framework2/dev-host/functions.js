'use strict';

// The dev host's function calls (B5, B6; build contract, section 9): what
// the runner checks before a function's code runs (runtime/wasm/runner/src/
// functions.rs may_call and check_input), then the call itself in a worker
// thread (function-worker.js), which answers as the runner's functions entry
// does. A repeat of a call still running waits for it (the runner's
// InFlight); a repeat after it answered gets the stored answer.
//
//   POST /_homeroom/v1/f/<name>   body: the input, a JSON object
//   200 the return value as JSON | fail's status and { error } | 403, 400, 404, 409, 413, 500

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ApiError, Refusal, fromJson, DEFAULT_MAX_LENGTH, ZONE_MAX_LENGTH, badRequest } = require('./function-input');

const MAX_INPUT = 1 << 20;
const STATE_PATH = path.join(__dirname, '..', '..', '..', 'app-runtime', 'homeroom', 'state.js');

/** Who may call (functions.rs may_call). */
function mayCall(call, role) {
  if (role === 'guest') throw new ApiError(401, 'account_required', 'sign in to do this');
  if (role === 'signed_in') throw new ApiError(403, 'join_required', 'join this app\'s community to do this');
  if (call === 'admin' && role !== 'admin') throw new ApiError(403, 'forbidden', 'only the app\'s admins may call this function');
}

function paramColumn(name, p) {
  return {
    name,
    type: p.type,
    required: !!p.required,
    maxLength: p.type === 'text' ? (p.maxLength ?? DEFAULT_MAX_LENGTH) : p.type === 'zone' ? ZONE_MAX_LENGTH : null,
    min: p.min ?? null,
    max: p.max ?? null,
    oneOf: Array.isArray(p.oneOf) ? p.oneOf : null,
  };
}

/** The input, checked against the declaration (functions.rs check_input). */
function checkInput(fn, body) {
  if (body.length > MAX_INPUT) throw new ApiError(413, 'too_large', `a function's input is at most ${MAX_INPUT >> 20} MiB`);
  let given;
  const text = body.toString('utf8');
  if (!text.trim()) given = {};
  else {
    try { given = JSON.parse(text); } catch { throw badRequest('the body is not JSON'); }
  }
  if (given === null || typeof given !== 'object' || Array.isArray(given)) throw badRequest('the input is an object of the function\'s parameters');
  for (const k of Object.keys(given)) {
    if (!Object.prototype.hasOwnProperty.call(fn.input, k)) throw badRequest(`unknown parameter ${JSON.stringify(k)}`, k);
  }
  const out = {};
  for (const name of Object.keys(fn.input).sort()) {
    const c = paramColumn(name, fn.input[name]);
    if (!Object.prototype.hasOwnProperty.call(given, name)) {
      if (c.required) throw badRequest(`${name} is required`, name);
      continue;
    }
    try {
      const t = fromJson(c, given[name]);
      out[name] = t == null ? null : (['int', 'ref', 'user'].includes(c.type) ? Number(t) : given[name]);
    } catch (err) {
      if (err instanceof Refusal) throw badRequest(`${name} ${err.message}`, name);
      throw err;
    }
  }
  return out;
}

class FunctionHost {
  constructor({ project, runtime, log = () => {} }) {
    this.project = project;
    this.runtime = runtime;
    this.log = log;
    this.worker = null;
    this.ready = null;
    this.loadErrors = [];
    this.waiting = new Map();
    this.inFlight = new Map();
    this.seq = 0;
  }

  /** Starts the worker; answers the files that did not load, [{ name, message }]. */
  async start() {
    if (!this.project.functions.size) return [];
    const worker = new Worker(path.join(__dirname, 'function-worker.js'), {
      workerData: {
        dir: this.project.dir,
        functions: [...this.project.functions.values()].map((f) => ({ name: f.name, file: f.file })),
        intl: this.project.usesIntl,
        dataAddr: this.runtime.dataAddr,
        statePath: STATE_PATH,
      },
      env: {},
      stdout: false,
      stderr: false,
    });
    this.worker = worker;
    this.ready = new Promise((resolve, reject) => {
      worker.on('message', (msg) => {
        if (msg.type === 'ready') { this.loadErrors = msg.errors; resolve(msg.errors); } else if (msg.type === 'reply') {
          const w = this.waiting.get(msg.id);
          if (w) { this.waiting.delete(msg.id); w.resolve({ status: msg.status, body: msg.body }); }
        } else if (msg.type === 'log') this.log(msg.level, msg.text);
      });
      worker.on('error', (err) => {
        this.log('error', `The functions' worker stopped: ${err && err.stack ? err.stack : err}`);
        reject(err);
      });
      worker.on('exit', () => {
        if (this.worker === worker) this.worker = null;
        for (const w of this.waiting.values()) w.resolve({ status: 503, body: JSON.stringify({ error: { code: 'unavailable', message: 'The function worker stopped. Retry the call.' } }) });
        this.waiting.clear();
        reject(new Error('The function worker stopped'));
      });
    });
    this.ready.catch(() => {});
    return this.ready;
  }

  async stop({ drain = false } = {}) {
    if (drain && this.inFlight.size) {
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(this.inFlight.values()),
          new Promise(resolve => { timer = setTimeout(resolve, 30000); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    const w = this.worker;
    this.worker = null;
    if (w) await w.terminate().catch(() => {});
  }

  /**
   * One call: { status, body } (a JSON string). `person` { id, username,
   * role }, `op` the gate's operation id.
   */
  async call({ name, body, person, op }) {
    const fn = this.project.declarations.functions[name];
    if (!fn || !this.project.functions.has(name)) {
      return { status: 404, body: JSON.stringify({ error: { code: 'not_found', message: `This app has no function ${name}.` } }) };
    }
    try {
      mayCall(fn.call, person.role);
      const input = checkInput(fn, body);
      const key = op ? JSON.stringify([person.id, op]) : null;
      if (key && this.inFlight.has(key)) return await this.inFlight.get(key);
      const p = this.send({ name, input, person, op });
      if (key) {
        this.inFlight.set(key, p);
        p.finally(() => this.inFlight.delete(key)).catch(() => {});
      }
      return await p;
    } catch (err) {
      if (err instanceof ApiError) return { status: err.status, body: err.body() };
      throw err;
    }
  }

  async send({ name, input, person, op }) {
    if (!this.worker) await this.start();
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve) => {
      this.waiting.set(id, { resolve });
      this.worker.postMessage({ type: 'call', id, name, input, pass: this.runtime.sign('fn', this.project.declHash, person, this.project.moduleHash), person: { id: person.id, username: person.username, role: person.role }, op: op || null });
    });
  }
}

module.exports = { FunctionHost, mayCall, checkInput, MAX_INPUT };
