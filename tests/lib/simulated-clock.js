'use strict';

// A simulated clock for suites whose code under test waits on timers.
//
//   const { useSimulatedClock } = require('./lib/simulated-clock');
//   useSimulatedClock();
//
// For every test in the file it mocks setTimeout, setInterval and Date with
// node:test's `mock.timers`, then runs a pump on the REAL setImmediate that
// moves the mocked clock forward `stepMs` per turn of the event loop. A turn
// runs after the promise jobs queued by the previous one, so code that awaits
// a timer, then a promise, then another timer sees time pass in the same
// order as on a quiet machine, and a suite's elapsed-time assertions, read
// with Date.now(), measure the simulated clock. A wait of two seconds costs a
// thousand turns of the event loop, a few milliseconds of real time.
//
// Every global the module under test reads at call time is covered. A module
// that captured a timer function or performance.now() at load time is not:
// give it a seam instead. setImmediate stays real; it is what drives the
// pump. Code that waits on real I/O (a child process, a socket) still waits
// for it in real time while the simulated clock races ahead, so a suite that
// does must not use this.

const test = require('node:test');
const { mock } = require('node:test');
const { setImmediate: realSetImmediate } = require('node:timers');

function useSimulatedClock({ stepMs = 2 } = {}) {
  let stop = null;
  test.beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    let running = true;
    const turn = () => {
      if (!running) return;
      mock.timers.tick(stepMs);
      realSetImmediate(turn);
    };
    realSetImmediate(turn);
    stop = () => { running = false; };
  });
  test.afterEach(() => {
    if (stop) stop();
    stop = null;
    mock.timers.reset();
  });
}

module.exports = { useSimulatedClock };
