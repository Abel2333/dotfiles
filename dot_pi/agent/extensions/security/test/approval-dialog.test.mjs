import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

// Resolve the host's Pi TUI using NODE_PATH when it is not installed in the checkout.
const tuiUrl = pathToFileURL(
  createRequire(import.meta.url).resolve("@earendil-works/pi-tui"),
).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      specifier === "@earendil-works/pi-tui" ? tuiUrl : specifier,
      context,
    );
  },
});
const { confirmApproval } = await import("../approval-dialog.ts").finally(() =>
  hooks.deregister(),
);

function mockTerminalEnvironment(t, { kitty = true, tty = true } = {}) {
  const windowId = process.env.KITTY_WINDOW_ID;
  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  t.after(() => {
    if (windowId === undefined) delete process.env.KITTY_WINDOW_ID;
    else process.env.KITTY_WINDOW_ID = windowId;
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
    else delete process.stdout.isTTY;
  });
  if (kitty) process.env.KITTY_WINDOW_ID = "42";
  else delete process.env.KITTY_WINDOW_ID;
  Object.defineProperty(process.stdout, "isTTY", {
    value: tty,
    configurable: true,
  });
}

function openApproval({ signal, writeError } = {}) {
  const writes = [];
  const terminal = {
    rows: 30,
    columns: 100,
    write(data) {
      writes.push(data);
      if (writeError) throw writeError;
    },
  };
  const theme = {
    fg: (_, text) => text,
    bg: (_, text) => text,
    bold: (text) => text,
  };
  let component;
  let onHandle;
  const result = confirmApproval(
    {
      mode: "tui",
      hasUI: true,
      signal,
      ui: {
        custom(factory, options) {
          onHandle = options.onHandle;
          return new Promise((done) => {
            component = factory(
              { terminal, requestRender() {} },
              theme,
              { matches: () => false },
              done,
            );
          });
        },
      },
    },
    "Private approval title",
    "Private request details\x1b]99;;preview\x07",
  );
  return {
    result,
    writes,
    mount: () => onHandle?.({}),
    render: () => component.render(80),
    press: (key) => component.handleInput(key),
  };
}

test("mounting a Kitty approval emits one unfocused-only English notification", async (t) => {
  mockTerminalEnvironment(t);
  const dialog = openApproval();
  assert.deepEqual(dialog.writes, []);
  dialog.mount();
  dialog.render();
  dialog.render();
  dialog.press("\x1b");
  assert.equal(await dialog.result, false);
  assert.deepEqual(dialog.writes, [
    "\x1b]99;o=unfocused:d=0;Pi \u2014 Approval required\x1b\\" +
      "\x1b]99;p=body;Return to Pi to review the request.\x1b\\",
  ]);
});

for (const [name, environment] of [
  ["another terminal", { kitty: false }],
  ["redirected output", { tty: false }],
]) {
  test(`${name} does not receive a Kitty approval notification`, async (t) => {
    mockTerminalEnvironment(t, environment);
    const dialog = openApproval();
    dialog.mount();
    dialog.press("\x1b");
    assert.equal(await dialog.result, false);
    assert.deepEqual(dialog.writes, []);
  });
}

test("an approval cancelled before mounting does not notify", async (t) => {
  mockTerminalEnvironment(t);
  const controller = new AbortController();
  const dialog = openApproval({ signal: controller.signal });
  controller.abort();
  dialog.mount();
  assert.equal(await dialog.result, false);
  assert.deepEqual(dialog.writes, []);
});

test("terminal write failure leaves the approval decision available", async (t) => {
  mockTerminalEnvironment(t);
  const dialog = openApproval({
    writeError: new Error("terminal write failed"),
  });
  dialog.mount();
  dialog.render();
  dialog.press("\x1b[C");
  dialog.press("\r");
  assert.equal(await dialog.result, true);
  assert.equal(dialog.writes.length, 1);
});

test("RPC retains its normal confirmation even in a Kitty environment", async (t) => {
  mockTerminalEnvironment(t);
  const confirmed = await confirmApproval(
    {
      mode: "rpc",
      hasUI: true,
      ui: {
        custom: () => assert.fail("RPC has no terminal overlay"),
        confirm: async () => true,
      },
    },
    "Approval title",
    "Preview",
  );
  assert.equal(confirmed, true);
});
