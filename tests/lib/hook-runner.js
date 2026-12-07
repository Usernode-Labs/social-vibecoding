'use strict';

// Run one React hook across renders, in-process, with no DOM.
//
// tests/lib/render-tsx.js renders once, statically: no state survives and no
// effect runs, so it cannot show what a hook does on the second render. This
// is just enough React for that: state that persists and re-renders when set,
// refs, and effects run after each commit when their deps change (every
// commit without deps). A set while rendering re-runs the render at once, as
// React does, before anything commits; a set from a handler commits at once,
// as a discrete event does. Everything else is the real React, so a module
// that makes a context or a memo at load still loads.
//
//   const runner = hookRunner();
//   const { useHeld } = loadTsx(LISTS, { stubs: { react: runner.React } });
//   let out = runner.render(useHeld, lines);   // first render
//   out.handlers.onPointerEnter();             // an event: re-renders
//   out = runner.render(useHeld, nextLines);   // new props
//
// tests/composer-keyboard.test.js keeps a smaller one, for refs and effects.

const path = require('node:path');

const FRONTEND = path.join(__dirname, '..', '..', 'frontend');

function hookRunner() {
  const real = require(require.resolve('react', { paths: [FRONTEND] }));
  let slots = [];
  let i = 0;
  let pending = [];
  let dirty = false;
  let rendering = false;
  let current = null;
  let result;

  const React = {
    ...real,
    useRef(init) {
      const k = i++;
      if (!slots[k]) slots[k] = { current: init };
      return slots[k];
    },
    useState(init) {
      const k = i++;
      if (!slots[k]) {
        const slot = { value: typeof init === 'function' ? init() : init };
        slot.set = (next) => {
          const value = typeof next === 'function' ? next(slot.value) : next;
          if (Object.is(value, slot.value)) return;
          slot.value = value;
          dirty = true;
          if (!rendering && current) commit();
        };
        slots[k] = slot;
      }
      return [slots[k].value, slots[k].set];
    },
    useEffect(fn, deps) {
      const k = i++;
      const prev = slots[k];
      const changed = !prev || !deps || !prev.deps || deps.some((d, j) => !Object.is(d, prev.deps[j]));
      if (!prev) slots[k] = { deps: null, cleanup: null };
      if (changed) pending.push(() => {
        if (slots[k].cleanup) slots[k].cleanup();
        slots[k].deps = deps;
        const c = fn();
        slots[k].cleanup = typeof c === 'function' ? c : null;
      });
    },
  };

  function commit() {
    for (let n = 0; ; n += 1) {
      if (n > 25) throw new Error('hookRunner: too many re-renders');
      dirty = false;
      i = 0;
      pending = [];
      rendering = true;
      try {
        result = current.hook(...current.args);
      } finally {
        rendering = false;
      }
      if (!dirty) break;
    }
    const effects = pending.splice(0);
    effects.forEach((run) => run());
    // An effect that set state has re-rendered already (its set committed).
  }

  return {
    React,
    /** Render `hook(...args)` (again, with these args) and commit; returns what it returned. */
    render(hook, ...args) {
      current = { hook, args };
      commit();
      return result;
    },
    /** What the last committed render returned (after a handler, the re-render's). */
    get result() {
      return result;
    },
    unmount() {
      slots.forEach((s) => s && s.cleanup && s.cleanup());
      slots = [];
      current = null;
    },
  };
}

module.exports = { hookRunner };
