const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const walletSheetSource = fs.readFileSync(
  // #1079 chunk B: same module, now inside the React bundle.
  path.join(__dirname, '..', 'frontend', 'src', 'features', 'header', 'wallet-sheet.js'),
  'utf8'
);

function loadWalletSheet(extra = {}) {
  const sandbox = { console: { warn() {} } };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  // The module is an ordinary bundle module and pulls its store and portal
  // helpers in by name. This test stubs `_renderChip` / `_renderSheetBody`
  // outright, so it needs the bindings to exist rather than to work — drop the
  // import lines and bind inert stand-ins, same technique as
  // tests/challenge-template-prefill.test.js. `t`, `requireAdult` and
  // `attachKeyboardSurface` come in the same way for the sheet-opening test.
  sandbox.walletSheetStore = { set() {}, get: () => ({}), subscribe: () => () => {} };
  sandbox.WALLET_EMPTY = {};
  sandbox.mountWalletSheet = () => {};
  sandbox.unmountWalletSheet = () => {};
  sandbox.t = (key) => key;
  sandbox.requireAdult = () => Promise.resolve(true);
  sandbox.attachKeyboardSurface = () => () => {};
  Object.assign(sandbox, extra);
  vm.createContext(sandbox);
  vm.runInContext(walletSheetSource.replace(/^import[^\n]*\n/gm, ''), sandbox);
  return sandbox.WalletSheet;
}

test('session admission drops old wallet snapshots and refreshes on reopen',
  async () => {
    const wallet = loadWalletSheet();
    let chipRenders = 0;
    let sheetRenders = 0;
    wallet._state = { address: 'wallet-A' };
    wallet._records = [{ hash: 'tx-A' }];
    wallet._sheet = {};
    wallet._renderChip = () => { chipRenders += 1; };
    wallet._renderSheetBody = () => { sheetRenders += 1; };

    await wallet._setSessionWalletAdmission(false);

    assert.equal(wallet._state, null);
    assert.equal(wallet._records, null);
    assert.equal(chipRenders, 1);
    assert.equal(sheetRenders, 1);

    wallet._refreshState = async () => { wallet._state = { address: 'wallet-B' }; };
    wallet._refreshRecords = async () => { wallet._records = [{ hash: 'tx-B' }]; };
    await wallet._setSessionWalletAdmission(true);

    assert.equal(wallet._state.address, 'wallet-B');
    assert.equal(wallet._records[0].hash, 'tx-B');
    assert.equal(chipRenders, 2);
    assert.equal(sheetRenders, 2);
  });

test('opening the sheet attaches the keyboard surface to its panel once, and dismissing detaches it',
  async () => {
    // The panel is the scroller the reveal works in (#7291). The kit's sheet
    // already rides the keys, so this attaches without `ride`.
    const created = [];
    const makeEl = () => ({ className: '', id: '', textContent: '', appendChild() {} });
    let onDismiss = null;
    let attachedTo = null;
    let attachCalls = 0;
    let detachCalls = 0;
    const wallet = loadWalletSheet({
      document: {
        createElement: () => { const el = makeEl(); created.push(el); return el; },
        addEventListener() {},
      },
      PlatformUI: {
        sheet(opts) { onDismiss = opts.onDismiss; return { dismiss() {}, el: {} }; },
      },
      attachKeyboardSurface(panel) {
        attachCalls += 1;
        attachedTo = panel;
        return () => { detachCalls += 1; };
      },
    });
    wallet._demo = 'wallet-sheet';

    await wallet._openSheet();

    assert.equal(attachCalls, 1);
    assert.equal(attachedTo, created[0], 'the panel the title and body are appended to');
    assert.equal(created[0].className, 'wallet-sheet-panel px-4 pb-4 overflow-y-auto');

    // A second open while the sheet is up does not attach twice.
    await wallet._openSheet();
    assert.equal(attachCalls, 1);

    onDismiss();
    assert.equal(detachCalls, 1);
    assert.equal(wallet._kbDetach, null);
    assert.equal(wallet._sheet, null);
  });
