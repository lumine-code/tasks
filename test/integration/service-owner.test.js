const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const childProcess = require("node:child_process");
const { Disposable, CompositeDisposable } = require("lumine");
const windowService = require("../helpers/window-service");

describe("Tasks consumed service ownership", () => {
  let main, leases, bars, StatusBarView;
  const tiles = (bar) =>
    bar.getLeftTiles().filter((tile) => tile.getItem().matches?.(".tasks-status"));

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const status = await lumine.packages.activatePackage("status-bar");
    StatusBarView = status.mainModule.statusBar.constructor;
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    t.mock.method(main, "refreshTargets", globalThis.mockResult.resolve([]));
    lumine.config.set("tasks.statusBar", false);
    leases = new CompositeDisposable();
    bars = [];
  });

  afterEach(async () => {
    leases.dispose();
    await lumine.packages.deactivatePackage("tasks");
    for (const bar of bars) bar.destroy();
  });

  function bar() {
    const value = new StatusBarView();
    bars.push(value);
    globalThis.attachToDOM(value.element);
    return value;
  }

  function consumeStatus(value) {
    const lease = main.consumeStatusBar(windowService(value));
    leases.add(lease);
    return lease;
  }

  function work(t) {
    return {
      add: t.mock.fn(),
      dispose: t.mock.fn(),
    };
  }

  function indie(t) {
    return {
      setAllMessages: t.mock.fn(),
      dispose: t.mock.fn(),
    };
  }

  function start(manager = main.manager, id = "controlled-job") {
    const job = { id, name: "Controlled", state: "running" };
    manager.emitter.emit("did-start-job", job);
    return job;
  }

  it("keeps one tile for a shared bar and restores the latest surviving A-B-A edge", () => {
    lumine.config.set("tasks.statusBar", true);
    const a = bar(),
      b = bar();
    const first = consumeStatus(a);
    const middle = consumeStatus(b);
    const last = consumeStatus(a);
    assert.equal(tiles(a).length, 1);
    assert.equal(tiles(b).length, 0);
    last.dispose();
    assert.equal(tiles(a).length, 0);
    assert.equal(tiles(b).length, 1);
    middle.dispose();
    assert.equal(tiles(a).length, 1);
    const duplicate = consumeStatus(a);
    first.dispose();
    assert.equal(tiles(a).length, 1);
    duplicate.dispose();
    assert.equal(tiles(a).length, 0);
  });

  it("retires a staged tile before a reentrant provider moves the shared element", (t) => {
    lumine.config.set("tasks.statusBar", true);
    const a = bar(),
      b = bar();
    const add = a.addLeftTile.bind(a);
    t.mock.method(a, "addLeftTile", (options) => {
      const tile = add(options);
      consumeStatus(b);
      return tile;
    });
    consumeStatus(a);
    assert.equal(tiles(a).length, 0);
    assert.equal(tiles(b).length, 1);
    assert.equal(main.statusTile.getItem(), main.statusElement);
    assert.equal(main.statusElement.closest("status-bar"), b.element);
  });

  it("ignores a retained window observer from an activation that has retired", () => {
    let callback;
    leases.add(
      main.consumeStatusBar({
        observeWindows(create) {
          callback = create;
          return new Disposable();
        },
      }),
    );
    main.deactivate();
    main.activate();
    const edges = main.statusEdges.length;
    const staleBar = bar();
    leases.add(callback(staleBar));
    assert.equal(main.statusEdges.length, edges);
    assert.equal(tiles(staleBar).length, 0);
  });

  it("starts a job on the surviving provider during another consumer's cleanup", (t) => {
    const hub = new lumine.packages.serviceHub.constructor();
    const previous = { create: t.mock.fn(() => work(t)) };
    const newest = { create: t.mock.fn(() => work(t)) };
    try {
      hub.consume("busy-signal", "^1", (service) => ({
        dispose() {
          if (service === newest) start();
        },
      }));
      hub.consume("busy-signal", "^1", main.consumeBusySignal.bind(main));
      hub.provide("busy-signal", "1.0.0", previous);
      hub.provide("busy-signal", "1.0.0", newest).dispose();
      assert.equal(previous.create.mock.callCount(), 1);
      assert.equal(newest.create.mock.callCount(), 0);
    } finally {
      hub.clear();
    }
  });

  it("releases the other active reporters when one provider handle fails to dispose", (t) => {
    const failure = new Error("Cannot detach the first reporter");
    const first = work(t);
    first.dispose.mock.mockImplementation(() => {
      throw failure;
    });
    const second = work(t);
    const handles = [first, second];
    const lease = main.consumeBusySignal({ create: () => handles.shift() });
    start(main.manager, "first");
    start(main.manager, "second");
    assert.throws(
      () => lease.dispose(),
      (error) => error === failure,
    );
    assert.equal(second.dispose.mock.callCount(), 1);
    assert.equal(main.busyJobs.size, 0);
  });

  it("keeps active work until a shared busy payload's final lease retires", (t) => {
    const busy = work(t);
    const value = {
      create: t.mock.fn(() => busy),
    };
    const first = main.consumeBusySignal(value);
    const second = main.consumeBusySignal(value);
    leases.add(first, second);
    start();
    assert.equal(value.create.mock.callCount(), 1);
    second.dispose();
    assert.equal(busy.dispose.mock.callCount(), 0);
    first.dispose();
    assert.equal(busy.dispose.mock.callCount(), 1);
  });

  for (const boundary of ["create", "add"]) {
    it(`releases staged busy work when ${boundary} retires its activation`, (t) => {
      const manager = main.manager;
      const busy = work(t);
      const retire = () => {
        main.deactivate();
        main.activate();
      };
      if (boundary === "add") busy.add.mock.mockImplementation(retire);
      leases.add(
        main.consumeBusySignal({
          create: () => {
            if (boundary === "create") retire();
            return busy;
          },
        }),
      );
      start(manager);
      assert.equal(busy.dispose.mock.callCount(), 1);
      assert.equal(main.busyJobs.size, 0);
      if (boundary === "create") assert.equal(busy.add.mock.callCount(), 0);
    });
  }

  it("does not let old busy completion cleanup remove a new generation's job", (t) => {
    const manager = main.manager;
    const old = work(t);
    const replacement = work(t);
    leases.add(main.consumeBusySignal({ create: () => old }));
    const job = start(manager, "same-id");
    old.dispose.mock.mockImplementation(() => {
      main.deactivate();
      main.activate();
      leases.add(main.consumeBusySignal({ create: () => replacement }));
      start(main.manager, "same-id");
    });
    job.state = "passed";
    manager.emitter.emit("did-finish-job", job);
    assert.equal(main.busyJobs.size, 1);
    assert.equal(replacement.dispose.mock.callCount(), 0);
  });

  it("keeps new busy work when a finishing status refresh replaces its activation", (t) => {
    const manager = main.manager;
    const old = work(t);
    const replacement = work(t);
    leases.add(main.consumeBusySignal({ create: () => old }));
    const job = start(manager, "tasks-1");
    let replaced = false;
    let replacementJob;
    const availability = lumine.commands.onDidChange(() => {
      if (replaced || job.state !== "passed") return;
      replaced = true;
      availability.dispose();
      main.deactivate();
      main.activate();
      leases.add(main.consumeBusySignal({ create: () => replacement }));
      replacementJob = start(main.manager, "tasks-1");
    });
    leases.add(availability);

    job.state = "passed";
    manager.emitter.emit("did-finish-job", job);

    assert.equal(replaced, true);
    assert.notEqual(main.manager, manager);
    assert.equal(replacementJob.id, job.id);
    assert.equal(old.dispose.mock.callCount(), 1);
    assert.equal(main.busyJobs.size, 1);
    assert.equal(main.busyJobs.get(replacementJob.id)?.busy, replacement);
    assert.equal(replacement.dispose.mock.callCount(), 0);
  });

  it("creates one indie for a shared registry and owns distinct registry resources", (t) => {
    const one = indie(t),
      two = indie(t);
    const register = t.mock.fn(() => one);
    const first = main.consumeLinterRegistry(register);
    const second = main.consumeLinterRegistry(register);
    leases.add(
      first,
      second,
      main.consumeLinterRegistry(() => two),
    );
    assert.equal(register.mock.callCount(), 1);
    first.dispose();
    assert.equal(one.dispose.mock.callCount(), 0);
    second.dispose();
    assert.equal(one.dispose.mock.callCount(), 1);
    main.deactivate();
    assert.equal(one.dispose.mock.callCount(), 1);
    assert.equal(two.dispose.mock.callCount(), 1);
  });

  it("releases an indie returned after its factory retires the owner", (t) => {
    const delegate = indie(t);
    leases.add(
      main.consumeLinterRegistry(() => {
        main.deactivate();
        main.activate();
        return delegate;
      }),
    );
    assert.equal(delegate.dispose.mock.callCount(), 1);
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.equal(main.linterEdges.length, 0);
  });

  it("publishes detached diagnostic snapshots and skips unchanged message references", (t) => {
    const diagnostic = {
      severity: "warning",
      excerpt: "Original",
      location: {
        file: path.resolve("source.tex"),
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };
    t.mock.method(main.manager, "getMessages", globalThis.mockResult.value([diagnostic]));
    const delegate = indie(t);
    delegate.setAllMessages.mock.mockImplementation((messages) => {
      messages[0].excerpt = "Consumer edit";
    });
    leases.add(main.consumeLinterRegistry(() => delegate));
    main.publishDiagnostics();
    assert.equal(delegate.setAllMessages.mock.callCount(), 1);
    assert.equal(diagnostic.excerpt, "Original");
  });

  it("restarts publication with the newest diagnostics after a reentrant update", (t) => {
    let messages = [];
    t.mock.method(main.manager, "getMessages", () => messages);
    const one = indie(t),
      two = indie(t);
    leases.add(
      main.consumeLinterRegistry(() => one),
      main.consumeLinterRegistry(() => two),
    );
    one.setAllMessages.mock.mockImplementation((snapshot) => {
      if (snapshot[0]?.excerpt === "Intermediate") {
        messages = [{ excerpt: "Newest" }];
        main.publishDiagnostics();
      }
    });
    messages = [{ excerpt: "Intermediate" }];
    main.publishDiagnostics();
    assert.deepEqual(two.setAllMessages.mock.calls.at(-1).arguments, [[{ excerpt: "Newest" }]]);
    const intermediate = [[{ excerpt: "Intermediate" }]];
    assert.equal(
      two.setAllMessages.mock.calls.some((call) => isDeepStrictEqual(call.arguments, intermediate)),
      false,
    );
  });

  it("does not start compilers or busy work while binding services and querying state", (t) => {
    const spawn = t.mock.method(childProcess, "spawn", () => {});
    const create = t.mock.fn(globalThis.mockResult.value(work(t)));
    const prepare = t.mock.fn();
    const manager = main.provideTasks();
    leases.add(
      manager.registerProvider({
        id: "query-only",
        name: "Query only",
        supports: () => true,
        prepare,
      }),
    );
    leases.add(
      main.consumeBusySignal({ create }),
      main.consumeLinterRegistry(() => indie(t)),
    );
    manager.getJobs();
    manager.getLogs();
    manager.getMessages();
    manager.getObserved();
    manager.getArtifacts(path.resolve("query.tex"));
    main.publishDiagnostics();
    assert.equal(prepare.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(spawn.mock.callCount(), 0);
  });

  it("does not register buffer listeners through a copied retired observation callback", (t) => {
    const observe = lumine.workspace.observeTextEditorBuffers.bind(lumine.workspace);
    let callback;
    t.mock.method(lumine.workspace, "observeTextEditorBuffers", (create) => {
      callback = create;
      return observe(create);
    });
    main.deactivate();
    main.activate();
    const retired = callback;
    main.deactivate();
    main.activate();
    const editor = lumine.workspace.buildTextEditor();
    const buffer = editor.getBuffer();
    const grammar = t.mock.method(buffer, "onDidChangeLanguageMode");
    const pathChange = t.mock.method(buffer, "onDidChangePath");
    try {
      retired(buffer, () => editor);
      assert.equal(grammar.mock.callCount(), 0);
      assert.equal(pathChange.mock.callCount(), 0);
      const current = callback(buffer, () => editor);
      assert.equal(grammar.mock.callCount(), 1);
      assert.equal(pathChange.mock.callCount(), 1);
      assert.equal(main.buildSources.has(buffer), true);
      current.dispose();
      assert.equal(main.buildSources.has(buffer), false);
      assert.equal(grammar.mock.calls.at(0).result.disposed, true);
      assert.equal(pathChange.mock.calls.at(0).result.disposed, true);
    } finally {
      editor.destroy();
    }
  });

  it("ignores copied configuration callbacks and queued refreshes from a retired activation", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    let callback;
    t.mock.method(lumine.project, "onDidChangeFiles", (changed) => {
      callback = changed;
      return new Disposable();
    });
    main.deactivate();
    main.activate();
    const retired = callback;
    const events = [{ path: path.resolve("nested", ".lumine/tasks.json") }];
    retired(events);
    main.deactivate();
    main.activate();
    const current = callback;
    main.refreshTargets.mock.resetCalls();
    t.mock.timers.tick(150);
    assert.equal(main.refreshTargets.mock.callCount(), 0);
    retired(events);
    t.mock.timers.tick(150);
    assert.equal(main.refreshTargets.mock.callCount(), 0);
    current(events);
    t.mock.timers.tick(150);
    assert.equal(main.refreshTargets.mock.callCount(), 1);
    globalThis.assertCalledWith(main.refreshTargets, { reloadConfig: false });
  });

  it("suppresses a rejected status toggle after its activation is replaced", async (t) => {
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const panel = main.ensurePanel();
    let reject;
    const opening = new Promise((_resolve, fail) => {
      reject = fail;
    });
    t.mock.method(panel, "toggle", () => opening);
    main.statusElement.click();
    main.deactivate();
    main.activate();
    reject(new Error("Obsolete panel toggle"));
    await opening.catch(() => {});
    assert.equal(notify.mock.callCount(), 0);
  });
});
