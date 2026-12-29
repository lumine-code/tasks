const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("Tasks lifecycle notifications", () => {
  let main, directory, source, children, leases, notices;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const plan = () => ({ cmd: "notifications-fixture", args: [], cwd: directory });

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.unset("tasks.showNotifications");
    notices = Object.fromEntries(
      ["addInfo", "addSuccess", "addError", "addWarning"].map((method) => [
        method,
        t.mock.method(lumine.notifications, method, () => ({
          dismiss: t.mock.fn(),
        })),
      ]),
    );
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-notifications-"));
    source = path.join(directory, "source.txt");
    fs.writeFileSync(source, "source\n");
    children = [];
    leases = [];
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(childProcess, "spawn", (command, args, options) => {
      if (command !== "notifications-fixture") return realSpawn(command, args, options);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (signal) => {
        queueMicrotask(() => child.emit("close", null, signal));
        return true;
      };
      children.push(child);
      return child;
    });
  });

  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("tasks");
    for (const child of children) child.emit("close", 0, null);
    await lumine.fileWatchClient.settlePendingTeardown();
    const owned = path.resolve(directory);
    if (
      path.dirname(owned) !== path.resolve(os.tmpdir()) ||
      !path.basename(owned).startsWith("tasks-notifications-")
    )
      throw new Error("Unsafe notification fixture cleanup.");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function provider(options = {}) {
    const lease = main.manager.registerProvider({
      id: "notifications-fixture",
      name: "Fixture",
      supports: () => true,
      prepare: plan,
      ...options,
    });
    leases.push(lease);
    return lease;
  }

  function run(reason = "manual") {
    return main.manager.run({ providerId: "notifications-fixture", filePath: source, reason });
  }

  async function started(reason) {
    const job = run(reason);
    await window.conditionPromise(() => Boolean(job.process), "the notification fixture to start");
    return job;
  }

  async function complete(code = 0, reason) {
    const job = await started(reason);
    job.process.emit("close", code, null);
    await job.completion;
    return job;
  }

  it("closes only the chosen execution's start and result through Mark as read", async () => {
    for (const notice of Object.values(notices)) notice.mock.restore();
    await lumine.packages.activatePackage("notifications");
    provider({
      collectResult: () => ({
        actions: [{ id: "open-result", label: "Open Result", run: async () => true }],
      }),
    });
    const offset = lumine.notifications.getNotifications().length;
    const previous = await complete();
    await complete();
    const [start, result, nextStart, nextResult] = lumine.notifications
      .getNotifications()
      .slice(offset)
      .filter((notice) => notice.getMessage().endsWith(": Fixture"));
    const view = lumine.views.getView(nextResult);
    await view.getRenderPromise();
    const actions = [...view.element.querySelectorAll(".btn-toolbar .btn")];
    assert.deepEqual(
      actions.map((button) => button.textContent),
      ["Open log", "Mark as read", "Open Result"],
    );
    actions[1].click();
    assert.equal(nextStart.isDismissed(), true);
    assert.equal(nextResult.isDismissed(), true);
    assert.equal(start.isDismissed(), false);
    assert.equal(result.isDismissed(), false);
    assert.deepEqual([...main.unseenJobs.values()], [previous]);
    result.dismiss();
    assert.equal(start.isDismissed(), true);
    assert.deepEqual([...main.unseenJobs.values()], [previous]);
  });

  function expectQuiet() {
    for (const notice of Object.values(notices)) assert.equal(notice.mock.callCount(), 0);
  }

  function checked() {
    return lumine.commands.getCommandState("tasks:toggle-mute", {
      target: lumine.workspace.getElement(),
    }).checked;
  }

  function button(call, text) {
    return call.arguments[1].buttons.find((action) => action.text === text);
  }

  function expectMuteControls(panel, muted, selected) {
    for (const control of [panel.listMuteButton, panel.muteButton]) {
      assert.equal(control.classList.contains("icon-mute"), muted);
      assert.equal(control.classList.contains("icon-unmute"), !muted);
      assert.equal(control.classList.contains("selected"), selected);
      assert.equal(control.getAttribute("aria-pressed"), String(muted));
    }
  }

  it("announces an accepted execution while preparation is pending and completes it once", async () => {
    let release;
    provider({ prepare: () => new Promise((resolve) => (release = resolve)) });
    const job = run();
    assert.equal(job.state, "preparing");
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addInfo.mock.calls.at(-1).arguments[0], "Task started: Fixture");
    assert.ok(notices.addInfo.mock.calls.at(-1).arguments[1].detail.includes(job.filePath));
    assert.equal(notices.addInfo.mock.calls.at(-1).arguments[1].buttons, undefined);
    assert.equal(run(), job);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    await tick();
    assert.equal(children.length, 0);
    assert.equal(notices.addSuccess.mock.callCount(), 0);

    release(plan());
    await window.conditionPromise(() => Boolean(job.process), "preparation to release the process");
    job.process.stdout.emit("data", Buffer.from("one\n"));
    job.process.stderr.emit("data", Buffer.from("two\n"));
    job.process.emit("close", 0, null);
    await job.completion;

    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addSuccess.mock.callCount(), 1);
    const [message, options] = notices.addSuccess.mock.calls.at(-1).arguments;
    assert.equal(message, "Task completed: Fixture");
    assert.ok(options.detail.includes(job.filePath));
    assert.match(options.detail, /\b\d+(?:\.\d+)?\s*(?:ms|s)\b/);
    assert.match(options.detail, /(?:code|exit)[^\n]*0/i);
    assert.deepEqual(
      options.buttons.map((action) => action.text),
      ["Open log", "Mark as read"],
    );
    assert.equal(notices.addError.mock.callCount(), 0);
    assert.equal(notices.addWarning.mock.callCount(), 0);
  });

  it("reports preparation failure even when no compiler process can start", async () => {
    provider({
      prepare: () => {
        throw new Error("Compiler is unavailable");
      },
    });
    const job = run();
    await job.completion;
    assert.equal(job.state, "failed");
    assert.equal(children.length, 0);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addError.mock.callCount(), 1);
    const [message, options] = notices.addError.mock.calls.at(-1).arguments;
    assert.equal(message, "Task failed: Fixture");
    assert.ok(options.detail.includes(job.filePath));
    assert.ok(options.detail.includes("Compiler is unavailable"));
    assert.equal(notices.addSuccess.mock.callCount(), 0);
  });

  for (const code of [0, 7]) {
    it(`runs a provider action from a ${code === 0 ? "successful" : "failed"} result notification`, async (t) => {
      const action = t.mock.fn(async () => true);
      provider({
        collectResult: () => ({
          actions: [{ id: "open-result", label: "Open Result", run: action }],
        }),
      });
      const job = await complete(code);
      const notice = (code === 0 ? notices.addSuccess : notices.addError).mock.calls.at(-1);
      assert.equal(notices.addInfo.mock.calls.at(-1).arguments[1].buttons, undefined);
      assert.deepEqual(
        notice.arguments[1].buttons.map((entry) => entry.text),
        ["Open log", "Mark as read", "Open Result"],
      );

      await button(notice, "Open Result").onDidClick();

      assert.equal(action.mock.callCount(), 1);
      assert.equal(action.mock.calls.at(-1).arguments[0], job);
      assert.equal(action.mock.calls.at(-1).arguments[1].aborted, false);
      assert.equal(notice.result.dismiss.mock.callCount(), 1);
      assert.equal(main.panel, null);
      assert.deepEqual([...main.unseenJobs.values()], [job]);
    });
  }

  it("keeps a result notification when its provider action fails or retires", async (t) => {
    const action = t.mock.fn(
      (
        (error) => () =>
          Promise.reject(error)
      )(new Error("Output was removed")),
    );
    const lease = provider({
      collectResult: () => ({
        actions: [{ id: "open-result", label: "Open Result", run: action }],
      }),
    });
    await complete();
    const notice = notices.addSuccess.mock.calls.at(-1);
    await button(notice, "Open Result").onDidClick();
    assert.equal(notices.addError.mock.calls.at(-1).arguments[1].detail, "Output was removed");
    assert.equal(notice.result.dismiss.mock.callCount(), 0);
    lease.dispose();
    await button(notice, "Open Result").onDidClick();
    assert.equal(action.mock.callCount(), 1);
    assert.equal(notice.result.dismiss.mock.callCount(), 0);
  });

  for (const code of [0, 7]) {
    it(`reports a ${code === 0 ? "semantic" : "process"} failure from the terminal state`, async () => {
      provider({ collectResult: () => ({ failed: code === 0 }) });
      const job = await complete(code);
      assert.equal(job.state, "failed");
      assert.equal(notices.addError.mock.callCount(), 1);
      const [message, options] = notices.addError.mock.calls.at(-1).arguments;
      assert.equal(message, "Task failed: Fixture");
      assert.ok(options.detail.includes(job.filePath));
      assert.match(options.detail, new RegExp(new RegExp(`(?:code|exit)[^\\n]*${code}`, "i")));
      assert.equal(notices.addSuccess.mock.callCount(), 0);
      assert.equal(notices.addWarning.mock.callCount(), 0);
    });
  }

  it("announces cancellation during preparation and ignores its late result", async () => {
    let release;
    provider({ prepare: () => new Promise((resolve) => (release = resolve)) });
    const job = run();
    await tick();
    job.stop();
    await job.completion;
    release(plan());
    await tick();
    assert.equal(job.state, "cancelled");
    assert.equal(children.length, 0);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addWarning.mock.callCount(), 1);
    assert.equal(notices.addWarning.mock.calls.at(-1).arguments[0], "Task cancelled: Fixture");
    assert.ok(notices.addWarning.mock.calls.at(-1).arguments[1].detail.includes(job.filePath));
    assert.equal(notices.addError.mock.callCount(), 0);
    assert.equal(notices.addSuccess.mock.callCount(), 0);
  });

  it("coalesces duplicate save requests and announces each resulting execution once", async (t) => {
    provider();
    t.mock.method(main.manager, "automaticAllowed", () => true);
    const first = await started();
    assert.equal(run(), first);
    assert.equal(run("save"), first);
    assert.equal(run("save"), first);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    first.process.emit("close", 0, null);
    await first.completion;
    await window.conditionPromise(() => children.length === 2, "the coalesced save execution");
    const second = main.manager.getJobs().at(-1);
    assert.notEqual(second, first);
    assert.equal(second.reason, "save");
    second.process.emit("close", 0, null);
    await second.completion;
    assert.deepEqual(main.manager.getJobs(), [first, second]);
    assert.equal(notices.addInfo.mock.callCount(), 2);
    assert.equal(notices.addSuccess.mock.callCount(), 2);
    assert.equal(notices.addError.mock.callCount(), 0);
    assert.equal(notices.addWarning.mock.callCount(), 0);
  });

  it("keeps the panel closed and the editor focused for manual and save executions", async (t) => {
    provider();
    const editor = await lumine.workspace.open(source);
    const dock = lumine.workspace.getBottomDock();
    dock.hide();
    const ensurePanel = t.mock.method(main, "ensurePanel");
    editor.getElement().focus();
    try {
      await complete();
      await complete(0, "save");
      assert.equal(notices.addInfo.mock.callCount(), 2);
      assert.equal(notices.addSuccess.mock.callCount(), 2);
      assert.equal(ensurePanel.mock.callCount(), 0);
      assert.equal(main.panel, null);
      assert.equal(dock.isVisible(), false);
      assert.equal(editor.getElement().contains(document.activeElement), true);
    } finally {
      editor.destroy();
    }
  });

  it("opens a finished notification's exact log and acknowledges only that execution", async () => {
    provider();
    const failed = await complete(7);
    const notice = notices.addError.mock.calls.at(-1);
    const passed = await complete();
    const panel = main.ensurePanel();
    panel.selectJob(passed);
    lumine.workspace.getBottomDock().hide();
    assert.equal(main.unseenJobs.size, 2);

    await button(notice, "Open log").onDidClick();

    assert.equal(panel.getSelectedJob(), failed);
    assert.equal(panel.mode, "details");
    assert.equal(panel.output.contains(document.activeElement), true);
    assert.equal(main.isTasksPanelVisible(), true);
    assert.deepEqual([...main.unseenJobs.values()], [passed]);
    assert.equal(main.statusElement.dataset.state, "passed");
    assert.equal(notice.result.dismiss.mock.callCount(), 1);
    assert.equal(notices.addSuccess.mock.calls.at(-1).result.dismiss.mock.callCount(), 0);
    assert.deepEqual(main.manager.getJobs(), [failed, passed]);
  });

  it("marks only the chosen result read and recomputes severity without opening or focusing Tasks", async (t) => {
    provider();
    const passed = await complete();
    const passedNotice = notices.addSuccess.mock.calls.at(-1);
    const cancelled = await started();
    const cancelledSequence = notices.addInfo.mock.calls.at(-1).arguments[1].sequence;
    cancelled.stop();
    await cancelled.completion;
    const cancelledNotice = notices.addWarning.mock.calls.at(-1);
    const failed = await complete(7);
    const failedNotice = notices.addError.mock.calls.at(-1);
    assert.equal(typeof cancelledSequence, "symbol");
    assert.equal(cancelledNotice.arguments[1].sequence, cancelledSequence);
    assert.equal(
      failedNotice.arguments[1].sequence,
      notices.addInfo.mock.calls.at(-1).arguments[1].sequence,
    );
    assert.notEqual(failedNotice.arguments[1].sequence, cancelledSequence);
    const editor = await lumine.workspace.open(source);
    const dock = lumine.workspace.getBottomDock();
    dock.hide();
    editor.getElement().focus();
    const ensurePanel = t.mock.method(main, "ensurePanel");
    const set = t.mock.method(lumine.config, "set");
    try {
      assert.equal(main.statusElement.dataset.state, "failed");
      assert.equal(main.statusElement.dataset.new, "3");

      await button(failedNotice, "Mark as read").onDidClick();

      assert.deepEqual([...main.unseenJobs.values()], [passed, cancelled]);
      assert.equal(main.statusElement.dataset.state, "cancelled");
      assert.equal(main.statusElement.dataset.new, "2");
      assert.equal(failedNotice.result.dismiss.mock.callCount(), 1);
      assert.equal(cancelledNotice.result.dismiss.mock.callCount(), 0);
      await button(cancelledNotice, "Mark as read").onDidClick();
      assert.deepEqual([...main.unseenJobs.values()], [passed]);
      assert.equal(main.statusElement.dataset.state, "passed");
      assert.equal(main.statusElement.dataset.new, "1");
      assert.equal(cancelledNotice.result.dismiss.mock.callCount(), 1);

      passedNotice.result.dismiss();
      assert.deepEqual([...main.unseenJobs.values()], [passed]);
      assert.deepEqual(main.manager.getJobs(), [passed, cancelled, failed]);
      assert.equal(main.panel, null);
      assert.equal(ensurePanel.mock.callCount(), 0);
      assert.equal(dock.isVisible(), false);
      assert.equal(editor.getElement().contains(document.activeElement), true);
      assert.equal(set.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  for (const removal of ["removed", "pruned"]) {
    it(`ignores notification actions after their execution log was ${removal}`, async (t) => {
      provider();
      const first = await complete();
      const finishNotice = notices.addSuccess.mock.calls.at(-1);
      if (removal === "removed") main.manager.removeLog(first.id);
      else lumine.config.set("tasks.maxHistory", 1);
      const current = await complete(7);
      assert.equal(first.log.destroyed, true);
      assert.ok(!main.manager.getJobs().includes(first));
      const ensurePanel = t.mock.method(main, "ensurePanel");
      lumine.workspace.getBottomDock().hide();

      await button(finishNotice, "Open log").onDidClick();
      await button(finishNotice, "Mark as read").onDidClick();

      assert.equal(main.panel, null);
      assert.equal(ensurePanel.mock.callCount(), 0);
      assert.equal(lumine.workspace.getBottomDock().isVisible(), false);
      assert.deepEqual([...main.unseenJobs.values()], [current]);
      assert.equal(main.statusElement.dataset.state, "failed");
    });
  }

  it("ignores retained buttons from a retired generation even when the new execution reuses its id", async (t) => {
    provider();
    const previous = await complete();
    const finishNotice = notices.addSuccess.mock.calls.at(-1);
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    provider();
    const current = await complete(7);
    assert.equal(current.id, previous.id);
    const ensurePanel = t.mock.method(main, "ensurePanel");
    lumine.workspace.getBottomDock().hide();

    await button(finishNotice, "Open log").onDidClick();
    await button(finishNotice, "Mark as read").onDidClick();

    assert.equal(main.panel, null);
    assert.equal(ensurePanel.mock.callCount(), 0);
    assert.equal(lumine.workspace.getBottomDock().isVisible(), false);
    assert.deepEqual(main.manager.getJobs(), [current]);
    assert.deepEqual([...main.unseenJobs.values()], [current]);
    assert.equal(main.statusElement.dataset.state, "failed");
  });

  it("does not focus a replacement panel when notification navigation outlives its activation", async (t) => {
    provider();
    await complete();
    const notice = notices.addSuccess.mock.calls.at(-1);
    const panel = main.ensurePanel();
    let release;
    const showing = new Promise((resolve) => (release = resolve));
    t.mock.method(panel, "show", () => showing);
    const oldFocus = t.mock.method(panel, "focus");

    const opening = button(notice, "Open log").onDidClick();
    assert.equal(panel.show.mock.callCount(), 1);
    main.deactivate();
    main.activate();
    const replacement = main.ensurePanel();
    const replacementFocus = t.mock.method(replacement, "focus");
    release(panel);
    await opening;
    await tick();

    assert.equal(oldFocus.mock.callCount(), 0);
    assert.equal(replacementFocus.mock.callCount(), 0);
    assert.equal(replacement.getSelectedJob(), null);
    assert.equal(replacement.mode, "list");
  });

  it("keeps a result acknowledged when its notification action runs during publication", async (t) => {
    provider();
    const dismiss = t.mock.fn();
    notices.addError.mock.mockImplementation((_message, options) => {
      options.buttons.find((action) => action.text === "Mark as read").onDidClick();
      return { dismiss };
    });
    const failed = await complete(7);
    assert.equal(dismiss.mock.callCount(), 1);
    assert.equal(notices.addError.mock.callCount(), 1);
    assert.deepEqual(main.manager.getJobs(), [failed]);
    assert.equal(main.unseenJobs.size, 0);
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.panel, null);
  });

  it("starts enabled by default and keeps the checked mute command local", async (t) => {
    assert.equal(lumine.config.get("tasks.showNotifications"), true);
    assert.equal(main.muted, false);
    assert.equal(checked(), false);
    const set = t.mock.method(lumine.config, "set");
    await lumine.commands.dispatch(lumine.workspace.getElement(), "tasks:toggle-mute");
    assert.equal(main.muted, true);
    assert.equal(checked(), true);
    assert.equal(lumine.config.get("tasks.showNotifications"), true);
    main.setMuted(false);
    assert.equal(checked(), false);
    assert.equal(set.mock.callCount(), 0);
    assert.equal(main.panel, null);
  });

  it("initializes from disabled notifications and permits a local override", async (t) => {
    lumine.config.set("tasks.showNotifications", false);
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    assert.equal(main.muted, true);
    const panel = main.ensurePanel();
    expectMuteControls(panel, true, false);
    provider();
    await complete();
    expectQuiet();
    const set = t.mock.method(lumine.config, "set");
    main.toggleMute();
    assert.equal(main.muted, false);
    expectMuteControls(panel, false, true);
    assert.equal(lumine.config.get("tasks.showNotifications"), false);
    await complete();
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addSuccess.mock.callCount(), 1);
    assert.equal(set.mock.callCount(), 0);
  });

  it("resets local overrides when the global setting changes and applies mute at each event", async () => {
    provider();
    const panel = main.ensurePanel();
    expectMuteControls(panel, false, false);
    const first = await started();
    main.setMuted(true);
    expectMuteControls(panel, true, true);
    first.process.emit("close", 0, null);
    await first.completion;
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addSuccess.mock.callCount(), 0);
    lumine.config.set("tasks.showNotifications", false);
    expectMuteControls(panel, true, false);
    main.setMuted(false);
    assert.equal(main.muted, false);
    expectMuteControls(panel, false, true);
    lumine.config.set("tasks.showNotifications", true);
    assert.equal(main.muted, false);
    expectMuteControls(panel, false, false);
    main.setMuted(true);
    lumine.config.set("tasks.showNotifications", false);
    assert.equal(main.muted, true);
    expectMuteControls(panel, true, false);
    const second = await started();
    assert.equal(notices.addInfo.mock.callCount(), 1);
    lumine.config.set("tasks.showNotifications", true);
    assert.equal(main.muted, false);
    expectMuteControls(panel, false, false);
    second.process.emit("close", 0, null);
    await second.completion;
    assert.equal(notices.addSuccess.mock.callCount(), 1);
  });

  it("retains the local mute choice when the panel is destroyed and recreated", () => {
    main.setMuted(true);
    const first = main.ensurePanel();
    first.destroy();
    const replacement = main.ensurePanel();
    assert.notEqual(replacement, first);
    assert.equal(main.muted, true);
    assert.equal(checked(), true);
    main.toggleMute();
    assert.equal(main.muted, false);
    assert.equal(checked(), false);
  });

  it("does not replay executions completed before activation subscribes", async () => {
    main.deactivate();
    main.provideTasks();
    provider();
    const job = await complete();
    expectQuiet();
    main.activate();
    assert.deepEqual(main.manager.getJobs(), [job]);
    expectQuiet();
  });

  it("marks a start before notifying so a reentrant stop cannot announce it twice", async () => {
    provider();
    notices.addInfo.mock.mockImplementation(() => main.manager.getJobs().at(-1).stop());
    const job = run();
    await job.completion;
    assert.equal(job.state, "cancelled");
    assert.equal(children.length, 0);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addWarning.mock.callCount(), 1);
    assert.equal(notices.addSuccess.mock.callCount(), 0);
    assert.equal(notices.addError.mock.callCount(), 0);
  });

  it("ignores a retired execution when its start notification replaces the activation", async () => {
    provider();
    const previous = main.manager;
    notices.addInfo.mock.mockImplementation(() => {
      main.deactivate();
      main.activate();
    });
    const job = previous.run({ providerId: "notifications-fixture", filePath: source });
    await job.completion;
    await tick();
    assert.notEqual(main.manager, previous);
    assert.equal(children.length, 0);
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addWarning.mock.callCount(), 0);
    assert.equal(notices.addError.mock.callCount(), 0);
    assert.equal(notices.addSuccess.mock.callCount(), 0);
  });

  it("suppresses teardown and late completion notifications from a replaced generation", async () => {
    provider();
    const oldJob = await started();
    const child = oldJob.process;
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    child.emit("close", 7, null);
    await oldJob.completion;
    assert.equal(notices.addInfo.mock.callCount(), 1);
    assert.equal(notices.addWarning.mock.callCount(), 0);
    assert.equal(notices.addError.mock.callCount(), 0);
    provider();
    const current = await complete();
    assert.equal(current.id, oldJob.id);
    assert.equal(notices.addInfo.mock.callCount(), 2);
    assert.equal(notices.addSuccess.mock.callCount(), 1);
  });
});
