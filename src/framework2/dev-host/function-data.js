'use strict';

// One call uses one authenticated data-service socket. The data service owns
// transactions, replay records and the watch signal after a successful commit.
const net = require('node:net');
const { prepareValue } = require('pg/lib/utils');
const { encodeFrame, MAX_FRAME } = require('../data-client');

function parameter(value) {
  const prepared = prepareValue(value);
  return Buffer.isBuffer(prepared) ? '\\x' + prepared.toString('hex') : prepared;
}

const arrayElements = new Map([[1001, 17], [1115, 1114], [1185, 1184], [1182, 1082], [1021, 700], [1022, 701]]);
function valueOf(oid, value) {
  if (value == null) return null;
  if (arrayElements.has(oid) && Array.isArray(value)) {
    const elem = arrayElements.get(oid);
    return value.map(item => valueOf(Array.isArray(item) ? oid : elem, item));
  }
  if (oid === 1114 || oid === 1184) return typeof value === 'number' ? new Date(value) : value;
  if (oid === 1082) {
    const m = /^(\d{4,})-(\d\d)-(\d\d)$/.exec(value);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : value;
  }
  if (oid === 17) return Buffer.from(value, 'base64');
  if (oid === 700 || oid === 701) return Number(value);
  return value;
}

// Match the production function runner's read classification (calls.rs).
function isRead(sql) {
  const first = sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '').match(/^[A-Za-z]+/);
  return /^(SELECT|WITH|SHOW|VALUES|TABLE|EXPLAIN)$/i.test(first?.[0])
    && !/INSERT |UPDATE |DELETE |MERGE | FOR UPDATE| FOR SHARE| FOR NO KEY|NEXTVAL\(|SETVAL\(|PG_ADVISORY/i.test(sql);
}

function functionData(addr, pass, operation) {
  const port = Number(addr.split(':').pop());
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.setTimeout(35000, () => socket.destroy(new Error('The data service did not respond')));
  // A function can finish before its first database query. Observe connection
  // errors even if its reader hasn't requested a chunk yet.
  socket.on('error', () => {});
  const chunks = socket[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let tail = Promise.resolve();
  let seq = 0;
  let inTx = false;
  // Read exactly one frame even when TCP splits the header or the body.
  async function receive(n) {
    while (pending.length < n) {
      const { done, value } = await chunks.next();
      if (done) throw new Error('The data service closed the call');
      pending = Buffer.concat([pending, value]);
    }
    const result = pending.subarray(0, n);
    pending = pending.subarray(n);
    return result;
  }
  async function exchange(frame) {
    if (socket.destroyed) throw new Error('The data service closed the call');
    socket.write(encodeFrame({ pass, r: 1, ...frame }));
    const size = (await receive(4)).readUInt32LE();
    if (size > MAX_FRAME) throw new Error('Oversize data service reply');
    const answer = JSON.parse((await receive(size)).toString());
    if (answer.e) throw Object.assign(new Error(answer.e), answer);
    return answer;
  }
  let started = false;
  let now = Date.now();
  function request(frame) {
    const result = tail.then(async () => {
      if (operation && !started && (frame.tx === 'begin' || (frame.s && !isRead(frame.s)))) {
        await exchange({ rec: 'start', op: operation, v: { now } });
        started = true;
      }
      if (started && frame.s) return exchange({ ...frame, op: operation, seq: ++seq });
      return exchange(frame);
    });
    tail = result.catch(() => {});
    return result;
  }
  const record = (rec, v) => request({ rec, op: operation, v });
  async function query(c, text, values) {
    const st = typeof text === 'string' ? { text, values } : text;
    if (!st || typeof st.text !== 'string' || (st.values != null && !Array.isArray(st.values))) {
      throw new TypeError('db.query takes SQL and an array of parameters');
    }
    const a = await request({ c, s: st.text, p: (st.values || []).map(parameter) });
    const fields = a.f.map((name, i) => ({ name, dataTypeID: a.t[i] }));
    const rows = a.rows.map(row => {
      const items = row.map((v, i) => valueOf(a.t[i], v));
      return st.rowMode === 'array' ? items : Object.fromEntries(fields.map((f, i) => [f.name, items[i]]));
    });
    return { rows, fields, rowCount: a.n, command: a.cmd, oid: null, rowAsArray: st.rowMode === 'array' };
  }
  const db = Object.freeze({
    query: (text, values) => query(0, text, values),
    async tx(callback) {
      if (typeof callback !== 'function' || inTx) throw new Error('db.tx takes a callback and cannot be nested');
      inTx = true;
      let ended = false;
      try {
        await request({ c: 1, tx: 'begin' });
        const value = await callback(Object.freeze({ query: (text, values) => {
          if (ended) throw new Error('This transaction has ended');
          return query(1, text, values);
        } }));
        ended = true;
        await request({ c: 1, tx: 'commit' });
        return value;
      } catch (err) {
        ended = true;
        await request({ c: 1, tx: 'rollback' }).catch(() => {});
        throw err;
      } finally {
        inTx = false;
        await request({ c: 1, rel: true }).catch(() => {});
      }
    },
  });
  return {
    db, record, close: () => socket.destroy(),
    get started() { return started; },
    get now() { return new Date(now); },
    resume(start) { if (start) now = start.now; },
  };
}
module.exports = { functionData };
