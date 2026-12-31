const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("Shared Tasks status control", () => {
  let main, bar, directory, source, leases, children;
  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    const status = await lumine.packages.activatePackage("status-bar");
    bar = status.mainModule.statusBar;
    lumine.config.set("tasks.statusBar", true);
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-indicator-"));
    source = path.join(directory, "source.txt");
    fs.writeFileSync(source, "source\n");
    leases = [];
    children = [];
    const realSpawn = childProcess.spawn.bind(childProcess);
    t.mock.method(childProcess, "spawn", (command, args, options) => {
      if (command !== "fixture") return realSpawn(command, args, options);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        child.emit("close", null, "SIGTERM");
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
      !path.basename(owned).startsWith("tasks-indicator-")
    )
      throw new Error("Unsafe indicator fixture cleanup.");
    fs.rmSync(owned, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const tiles = () =>
    bar.getLeftTiles().filter((tile) => tile.getItem().matches?.(".tasks-status"));
  function provider(id, options = {}) {
    leases.push(
      main.manager.registerProvider({
        id,
        name: id,
        supports: () => true,
        prepare: () => ({ cmd: "fixture", cwd: directory, args: [] }),
        ...options,
      }),
    );
  }
  async function complete(id = "first", code = 0) {
    const job = main.manager.run({ providerId: id, filePath: source });
    await started(job);
    job.process.emit("close", code, null);
    await job.completion;
    return job;
  }
  const started = (job) =>
    window.conditionPromise(() => Boolean(job.process), "the status fixture to start");

  it("streams output to the live log and service without rebuilding history or diagnostics", async (t) => {
    provider("compiler");
    const job = main.manager.run({ providerId: "compiler", filePath: source });
    await started(job);
    const panel = main.ensurePanel();
    panel.showJob(job.id);
    panel.show();
    const refresh = t.mock.method(panel, "refreshJobs");
    const reports = t.mock.method(main, "publishDiagnostics");
    const updates = [];
    leases.push(main.manager.onDidChangeJob((value) => updates.push(value.stdout.length)));
    const output = job.process.stdout;

    for (let i = 0; i < 50; i++) output.emit("data", Buffer.from("ok\n"));
    assert.deepEqual(
      updates,
      Array.from({ length: 50 }, (_, i) => (i + 1) * 3),
    );
    assert.equal(panel.output.textContent, job.log.getText());
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(reports.mock.callCount(), 0);

    panel.hide();
    const previous = panel.output.textContent;
    for (let i = 0; i < 50; i++) output.emit("data", Buffer.from("more\n"));
    assert.equal(panel.output.textContent, previous);
    assert.equal(panel.followFrame.pending, false);
    assert.equal(updates.length, 100);
    panel.show();
    assert.equal(panel.output.textContent, job.log.getText());
    assert.ok(panel.output.textContent.endsWith("more\n".repeat(50)));
    assert.equal(refresh.mock.callCount(), 0);

    job.process.emit("close", 0, null);
    await job.completion;
    assert.equal(panel.element.dataset.state, "passed");
    assert.ok(refresh.mock.callCount() > 0);
    assert.ok(reports.mock.callCount() > 0);
  });

  it("leaves status and history alone when switching dock tabs or document targets", async (t) => {
    await main.refreshTask;
    const panel = main.ensurePanel();
    panel.show();
    const pane = lumine.workspace.paneForItem(panel);
    const dock = lumine.workspace.getBottomDock();
    const other = {
      element: document.createElement("div"),
      getTitle: () => "Other",
      getAllowedLocations: () => ["bottom"],
    };
    pane.addItem(other);
    try {
      const status = t.mock.method(main, "updateStatus");
      const history = t.mock.method(panel, "refreshJobs");
      pane.activateItem(other);
      dock.hide();
      dock.show();
      pane.activateItem(panel);
      assert.equal(main.isTasksPanelVisible(), true);
      const invalidate = t.mock.method(lumine.commands, "invalidateAvailability");
      main.manager.setTargets([{ id: "fixture:build", name: "Build" }]);
      assert.equal(invalidate.mock.callCount(), 1);
      assert.equal(status.mock.callCount(), 0);
      assert.equal(history.mock.callCount(), 0);
    } finally {
      await pane.destroyItem(other, true);
    }
  });

  it("owns one themed tools icon across multiple document providers", () => {
    provider("first");
    provider("second");
    assert.equal(tiles().length, 1);
    const element = tiles()[0].getItem();
    assert.equal(element.tagName, "STATUS-BAR-TILE");
    assert.equal(element.classList.contains("status-bar-item"), true);
    assert.notEqual(element.querySelector(".icon-tools.is-icon-only"), null);
    assert.equal(element.getAttribute("role"), "button");
    assert.equal(element.tabIndex, 0);
    assert.equal(main.statusNewIndicator.tagName, "SUP");
    assert.equal(main.statusNewIndicator.textContent, "");
    assert.equal(main.statusObservedCount.tagName, "SUB");
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusObservedCount.hidden, true);
    assert.equal(element.dataset.state, "idle");
    assert.equal(element.dataset.running, "false");
    const commands = lumine.contextMenu.templateForElement(element).map((item) => item.command);
    assert.deepEqual(commands.slice(0, 2), ["tasks:toggle", "tasks:toggle-focus"]);
    assert.ok(!commands.includes("tasks:show-tasks"));
    assert.ok(!commands.includes("tasks:toggle-panel"));
    assert.ok(!commands.includes("tasks:refresh-targets"));
    assert.ok(!commands.includes("tasks:refresh-tasks"));
  });

  it("adds only the focus shortcut and follows keymap overrides when reopened", () => {
    const [tooltip] = lumine.tooltips.findTooltips(main.statusElement);
    const content = () => {
      const element = document.createElement("div");
      element.innerHTML = tooltip.getTitle();
      return element;
    };
    const label = process.platform === "darwin" ? "⌥B" : "Alt+B";
    assert.equal(content().textContent, `${main.statusDescription} ${label}`);
    assert.equal(content().querySelector(".keystroke").textContent, label);
    const keys = lumine.keymaps.add("tasks-status-tooltip-spec", {
      ".tasks-status": { "alt-b": "native!", "alt-shift-b": "tasks:toggle-focus" },
    });
    try {
      assert.equal(
        content().querySelector(".keystroke").textContent,
        process.platform === "darwin" ? "⌥⇧B" : "Alt+Shift+B",
      );
    } finally {
      keys.dispose();
    }
    assert.equal(content().querySelector(".keystroke").textContent, label);
  });

  it("dispatches toggle on click and hides the panel on another click without toggling focus", async (t) => {
    const dispatch = t.mock.method(lumine.commands, "dispatch");
    const toggleCall = () =>
      dispatch.mock.calls.filter((call) => call.arguments[1] === "tasks:toggle").at(-1);
    const focus = t.mock.method(main, "toggleFocus");
    const select = t.mock.method(main, "selectTask");
    main.statusElement.click();
    await toggleCall().result;
    const panel = main.ensurePanel();
    assert.equal(lumine.workspace.getBottomDock().isVisible(), true);
    assert.equal(lumine.workspace.getBottomDock().getActivePaneItem(), panel);
    main.statusElement.click();
    await toggleCall().result;
    assert.equal(lumine.workspace.getBottomDock().isVisible(), false);
    assert.equal(focus.mock.callCount(), 0);
    assert.equal(select.mock.callCount(), 0);
    assert.equal(
      lumine.workspace
        .getBottomDock()
        .getPaneItems()
        .filter((item) => item === panel).length,
      1,
    );
  });

  it("toggles the Tasks view through the two public visibility commands", async () => {
    const workspace = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(workspace, "tasks:show-tasks"), false);
    assert.equal(lumine.commands.canDispatch(workspace, "tasks:toggle-panel"), false);
    await lumine.commands.dispatch(workspace, "tasks:toggle");
    const panel = main.ensurePanel();
    const dock = lumine.workspace.getBottomDock();
    assert.equal(dock.getActivePaneItem(), panel);
    assert.equal(dock.isVisible(), true);
    await lumine.commands.dispatch(workspace, "tasks:toggle");
    assert.equal(dock.isVisible(), false);
    await lumine.commands.dispatch(workspace, "tasks:toggle");
    assert.equal(main.ensurePanel(), panel);
    assert.equal(dock.isVisible(), true);
  });

  it("toggles focus with Alt+B between Tasks and the center editor without hiding the panel", async (t) => {
    const editor = await lumine.workspace.open(source);
    try {
      const toggle = t.mock.method(main, "toggleFocus");
      lumine.keymaps.handleKeyboardEvent(
        lumine.keymaps.constructor.buildKeydownEvent("b", {
          alt: true,
          target: editor.getElement(),
        }),
      );
      assert.equal(toggle.mock.callCount(), 1);
      await toggle.mock.calls.at(-1).result;
      const panel = main.ensurePanel();
      assert.equal(panel.element.contains(document.activeElement), true);
      lumine.keymaps.handleKeyboardEvent(
        lumine.keymaps.constructor.buildKeydownEvent("b", {
          alt: true,
          target: panel.element,
        }),
      );
      assert.equal(toggle.mock.callCount(), 2);
      await toggle.mock.calls.at(-1).result;
      assert.equal(editor.getElement().contains(document.activeElement), true);
      assert.equal(lumine.workspace.getBottomDock().isVisible(), true);
    } finally {
      editor.destroy();
    }
  });

  it("dispatches toggle with Enter and Space", (t) => {
    const dispatch = t.mock.method(lumine.commands, "dispatch", async () => {});
    for (const key of ["Enter", " "]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      main.statusElement.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.equal(dispatch.mock.callCount(), 2);
    for (const [target, command] of globalThis.callArgs(dispatch)) {
      assert.equal(target, main.statusElement);
      assert.equal(command, "tasks:toggle");
    }
  });

  it("aggregates provider activity and observation without adding extra controls", async () => {
    provider("first");
    provider("second");
    main.manager.setObserved({ providerId: "first", filePath: source }, true);
    main.manager.setObserved({ providerId: "second", filePath: source }, true);
    const first = main.manager.run({ providerId: "first", filePath: source });
    const second = main.manager.run({ providerId: "second", filePath: source });
    assert.equal(main.statusElement.dataset.running, "true");
    await Promise.all([started(first), started(second)]);
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(main.statusElement.dataset.observed, "1");
    assert.equal(main.statusObservedCount.textContent, "1");
    assert.equal(main.statusObservedCount.hidden, false);
    assert.ok(
      main.statusElement.getAttribute("aria-label").includes("2 active tasks, 1 observed document"),
    );
    assert.equal(tiles().length, 1);
    first.process.emit("close", 1, null);
    await first.completion;
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.equal(main.statusElement.dataset.running, "true");
    second.process.emit("close", 0, null);
    await second.completion;
    assert.equal(main.statusElement.dataset.new, "2");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.equal(main.statusElement.dataset.running, "false");
    assert.equal(main.statusIcon.classList.contains("is-icon-only"), true);
    main.manager.clearObserved();
    assert.equal(main.statusElement.dataset.observed, "0");
    assert.equal(main.statusObservedCount.hidden, true);
  });

  it("pulses the tools icon without underlining the tile until the last job finishes", async () => {
    provider("first");
    provider("second");
    const tile = main.statusElement;
    const icon = main.statusIcon;
    tile.style.setProperty("--text-color-warning", "rgb(140, 70, 5)");
    const idle = getComputedStyle(tile).boxShadow;
    const color = getComputedStyle(icon).color;
    const first = main.manager.run({ providerId: "first", filePath: source });
    assert.equal(getComputedStyle(tile).boxShadow, idle);
    const style = getComputedStyle(icon);
    if (
      matchMedia("(prefers-reduced-motion: reduce)").matches ||
      tile.closest(".disable-animations")
    ) {
      assert.equal(style.animationName, "none");
      assert.equal(style.color, "rgb(140, 70, 5)");
    } else {
      assert.equal(style.color, color);
      assert.equal(style.animationName, "tasks-status-pulse");
      assert.equal(style.animationIterationCount, "infinite");
      const pulse = icon.getAnimations().find((a) => a.animationName === "tasks-status-pulse");
      assert.ok(pulse);
      assert.equal(pulse.effect.getTiming().duration, 1600);
      pulse.pause();
      for (const [ms, opacity] of [
        [0, 1],
        [400, 0.7],
        [800, 0.4],
        [1200, 0.7],
        [1600, 1],
      ]) {
        // Sample inside the first 33 ms step. A fractional timeline can
        // resolve the exact keyframe boundary to the preceding step.
        pulse.currentTime = ms + 16;
        const actual = Number(style.opacity);
        assert.ok(Math.abs(actual - opacity) < 0.01, `opacity ${actual} near ${ms} ms`);
      }
      pulse.play();
      const bar = tile.parentElement;
      bar.classList.add("disable-animations");
      try {
        assert.equal(style.animationName, "none");
        assert.equal(style.color, "rgb(140, 70, 5)");
      } finally {
        bar.classList.remove("disable-animations");
      }
    }
    const second = main.manager.run({ providerId: "second", filePath: source });
    await Promise.all([started(first), started(second)]);
    first.process.emit("close", 1, null);
    await first.completion;
    assert.equal(tile.dataset.running, "true");
    assert.equal(getComputedStyle(tile).boxShadow, idle);
    second.process.emit("close", 0, null);
    await second.completion;
    assert.equal(getComputedStyle(icon).animationName, "none");
    assert.equal(getComputedStyle(tile).boxShadow, idle);
  });

  globalThis.itWithDocumentFocus(
    "pauses the running icon only for input in the focused editor",
    async (t) => {
      provider("compiler");
      const tile = main.statusElement;
      const icon = main.statusIcon;
      const job = main.manager.run({ providerId: "compiler", filePath: source });
      await started(job);
      const editor = lumine.workspace.buildTextEditor();
      t.after(() => editor.destroy());
      editor.setText("input");
      const element = editor.getElement();
      element.style.cssText = "position:fixed;inset:0;width:400px;height:200px";
      globalThis.attachToDOM(element);
      element.focus();
      const input = element.querySelector(".hidden-input");
      assert.ok(input.matches(":focus"), "the editor input has focus");
      const style = getComputedStyle(icon);
      if (
        matchMedia("(prefers-reduced-motion: reduce)").matches ||
        tile.closest(".disable-animations")
      ) {
        assert.equal(style.animationName, "none");
      } else {
        const pulse = icon.getAnimations().find((a) => a.animationName === "tasks-status-pulse");
        assert.equal(style.animationPlayState, "paused");
        await globalThis.waitForFrames(() => element.querySelector(".cursors.is-blinking"));
        assert.equal(style.animationPlayState, "running");
        editor.setCursorBufferPosition([0, 2]);
        await globalThis.waitForFrames(() => element.querySelector(".cursors:not(.is-blinking)"));
        assert.equal(style.animationPlayState, "paused");
        assert.ok(icon.getAnimations().includes(pulse), "resume the same pulse");
      }
      job.process.emit("close", 0, null);
      await job.completion;
    },
  );

  it("acknowledges all new logs when the history list opens and keeps retained failures neutral afterwards", async () => {
    provider("first");
    const iconColor = getComputedStyle(main.statusIcon).color;
    const passed = await complete();
    assert.equal(main.statusElement.dataset.state, "passed");
    const passedColor = getComputedStyle(main.statusNewIndicator).color;
    const cancelled = main.manager.run({ providerId: "first", filePath: source });
    await started(cancelled);
    cancelled.stop();
    await cancelled.completion;
    assert.equal(main.statusElement.dataset.state, "cancelled");
    const cancelledColor = getComputedStyle(main.statusNewIndicator).color;
    assert.notEqual(cancelledColor, passedColor);
    const failed = await complete("first", 1);
    assert.equal(main.statusElement.dataset.new, "3");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.notEqual(getComputedStyle(main.statusNewIndicator).color, cancelledColor);
    assert.equal(getComputedStyle(main.statusIcon).color, iconColor);
    assert.equal(main.statusNewIndicator.textContent, "3");
    assert.ok(
      main.statusElement
        .getAttribute("aria-label")
        .includes("3 new logs: 1 failed, 1 cancelled, 1 passed."),
    );
    await main.ensurePanel().show();
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusNewIndicator.textContent, "");
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(getComputedStyle(main.statusIcon).color, iconColor);
    assert.deepEqual(main.manager.getJobs(), [passed, cancelled, failed]);
    main.panel.hide();
    assert.equal(main.statusElement.dataset.state, "idle");
    main.manager.removeLog(passed.id);
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.deepEqual(main.manager.getJobs(), [cancelled, failed]);
  });

  it("reads only visible execution details and acknowledges the remaining results on Back", async () => {
    provider("first");
    const passed = await complete();
    const cancelled = main.manager.run({ providerId: "first", filePath: source });
    await started(cancelled);
    cancelled.stop();
    await cancelled.completion;
    const failed = await complete("first", 1);
    const originalLogs = [passed, cancelled, failed].map((job) => job.log.getText());
    const failedColor = getComputedStyle(main.statusNewIndicator).color;
    assert.equal(main.statusElement.dataset.new, "3");
    assert.equal(main.statusElement.dataset.state, "failed");

    const panel = main.ensurePanel();
    assert.equal(panel.showJob(failed.id), true);
    assert.equal(main.isTasksPanelVisible(), false);
    assert.equal(main.statusElement.dataset.new, "3");
    await panel.show();

    assert.equal(panel.getSelectedJob(), failed);
    assert.equal(main.statusElement.dataset.new, "2");
    assert.equal(main.statusNewIndicator.textContent, "2");
    assert.equal(main.statusElement.dataset.state, "cancelled");
    const cancelledColor = getComputedStyle(main.statusNewIndicator).color;
    assert.notEqual(cancelledColor, failedColor);
    panel.showJob(passed.id);
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "cancelled");

    const later = await complete("first", 1);
    const laterLog = later.log.getText();
    assert.equal(panel.getSelectedJob(), passed);
    assert.equal(main.statusElement.dataset.new, "2");
    assert.equal(main.statusNewIndicator.textContent, "2");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.equal(getComputedStyle(main.statusNewIndicator).color, failedColor);
    panel.showJob(cancelled.id);
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "failed");

    panel.backButton.click();

    assert.equal(panel.mode, "list");
    assert.equal(main.statusElement.dataset.new, "0");
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.deepEqual(main.manager.getJobs(), [passed, cancelled, failed, later]);
    assert.deepEqual(
      main.manager.getJobs().map((job) => job.log.getText()),
      [...originalLogs, laterLog],
    );
    for (const job of main.manager.getJobs()) assert.equal(job.log.destroyed, false);
  });

  it("acknowledges a restored visible history list without requiring panel focus", async () => {
    provider("first");
    const editor = await lumine.workspace.open(source);
    try {
      const first = await complete("first", 1);
      const second = await complete();
      const panel = main.deserializeTasksPanel();
      assert.equal(panel.mode, "list");
      assert.equal(main.statusElement.dataset.new, "2");

      await lumine.workspace.open(panel, {
        location: "bottom",
        activatePane: false,
        pending: false,
      });
      lumine.workspace.getBottomDock().show();
      editor.getElement().focus();

      assert.equal(main.isTasksPanelVisible(), true);
      assert.equal(panel.element.contains(document.activeElement), false);
      assert.equal(main.statusElement.dataset.new, "0");
      assert.equal(main.statusNewIndicator.hidden, true);
      assert.deepEqual(main.manager.getJobs(), [first, second]);
    } finally {
      editor.destroy();
    }
  });

  it("clears completed logs from the status menu without creating a panel or stopping active work", async (t) => {
    provider("first");
    const dock = lumine.workspace.getBottomDock();
    dock.hide();
    const ensurePanel = t.mock.method(main, "ensurePanel");
    const command = "tasks:clear-logs";
    const menu = lumine.contextMenu.templateForElement(main.statusElement);
    assert.equal(menu.find((item) => item.command === command).label, "Clear All Logs");
    assert.equal(lumine.commands.canDispatch(main.statusElement, command), false);
    const passed = await complete();
    const failed = await complete("first", 1);
    const cancelled = main.manager.run({ providerId: "first", filePath: source });
    await started(cancelled);
    cancelled.stop();
    await cancelled.completion;

    let releasePreparation, releaseCollection;
    provider("preparing", {
      prepare: () => new Promise((resolve) => (releasePreparation = resolve)),
    });
    provider("collecting", {
      collectResult: () => new Promise((resolve) => (releaseCollection = resolve)),
    });
    const preparing = main.manager.run({ providerId: "preparing", filePath: source });
    const running = main.manager.run({ providerId: "first", filePath: source });
    const collecting = main.manager.run({ providerId: "collecting", filePath: source });
    const active = [preparing, running, collecting];
    try {
      await window.conditionPromise(
        () => Boolean(collecting.process),
        "the collecting fixture to start",
      );
      collecting.process.emit("close", 0, null);
      await window.conditionPromise(
        () => Boolean(releaseCollection),
        "the result collector to wait",
      );
      assert.deepEqual(
        active.map((job) => job.state),
        ["preparing", "running", "collecting"],
      );
      assert.equal(lumine.commands.canDispatch(main.statusElement, command), true);
      assert.equal(main.statusElement.dataset.new, "3");

      await lumine.commands.dispatch(main.statusElement, command);

      assert.deepEqual(main.manager.getJobs(), active);
      for (const job of [passed, failed, cancelled]) assert.equal(job.log.destroyed, true);
      assert.deepEqual(
        active.map((job) => job.state),
        ["preparing", "running", "collecting"],
      );
      assert.equal(lumine.commands.canDispatch(main.statusElement, command), false);
      assert.equal(main.statusNewIndicator.hidden, true);
      assert.equal(main.statusElement.dataset.running, "true");
      assert.equal(main.panel, null);
      assert.equal(ensurePanel.mock.callCount(), 0);
      assert.equal(dock.isVisible(), false);
    } finally {
      main.manager.stopAll();
      releasePreparation?.({ cmd: "fixture", cwd: directory, args: [] });
      releaseCollection?.({});
      await Promise.all(active.map((job) => job.completion));
    }
  });

  it("keeps service-started provider results in the background", async (t) => {
    provider("first");
    const ensurePanel = t.mock.method(main, "ensurePanel");
    const job = await complete("first", 1);
    assert.equal(ensurePanel.mock.callCount(), 0);
    assert.equal(main.isTasksPanelVisible(), false);
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.deepEqual(main.manager.getJobs(), [job]);
  });

  it("keeps external observed-file changes in the background", async (t) => {
    provider("first");
    const handles = [];
    const watchFile = lumine.fileWatchClient.watchFile.bind(lumine.fileWatchClient);
    t.mock.method(lumine.fileWatchClient, "watchFile", (filePath) => {
      const handle = watchFile(filePath);
      if (filePath === source) handles.push(handle);
      return handle;
    });
    main.manager.setObserved({ providerId: "first", filePath: source }, true);
    assert.equal(handles.length, 1);
    await handles[0].ready;
    await main.manager.observed.get(main.manager.key("first", source)).observation.ready;
    const ensurePanel = t.mock.method(main, "ensurePanel");
    fs.writeFileSync(source, "changed externally\n");
    await window.conditionPromise(() => children.length === 1, "an observed build to start");
    const [job] = main.manager.getJobs();
    assert.equal(job.reason, "save");
    assert.equal(main.statusElement.dataset.running, "true");
    assert.equal(ensurePanel.mock.callCount(), 0);
    children[0].emit("close", 1, null);
    await job.completion;
    assert.equal(ensurePanel.mock.callCount(), 0);
    assert.equal(main.isTasksPanelVisible(), false);
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "failed");
    assert.equal(main.statusObservedCount.textContent, "1");
    assert.deepEqual(main.manager.getJobs(), [job]);
  });

  it("shows no new-log color or count for completions while the history list is visible", async () => {
    provider("first");
    await main.ensurePanel().show();
    const failed = await complete("first", 1);
    const passed = await complete();
    assert.deepEqual(main.manager.getJobs(), [failed, passed]);
    assert.equal(main.statusElement.dataset.state, "idle");
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusElement.dataset.running, "false");
    main.panel.hide();
    await complete();
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "passed");
  });

  it("counts a cancelled completion once and does not count individual output chunks", async () => {
    provider("first");
    const job = main.manager.run({ providerId: "first", filePath: source });
    await started(job);
    children[0].stdout.emit("data", Buffer.from("one"));
    children[0].stdout.emit("data", Buffer.from("two"));
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusElement.dataset.running, "true");
    job.stop();
    await job.completion;
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "cancelled");
    assert.equal(main.statusElement.dataset.running, "false");
    main.manager.removeLog(job.id);
    assert.equal(main.statusNewIndicator.hidden, true);
    assert.equal(main.statusElement.dataset.state, "idle");
  });

  it("acknowledges new logs when returning to the Tasks tab in an already open dock", async () => {
    provider("first");
    await main.ensurePanel().show();
    const panel = main.panel;
    const otherElement = document.createElement("div");
    const other = {
      getTitle: () => "Other",
      getElement: () => otherElement,
      getDefaultLocation: () => "bottom",
      getAllowedLocations: () => ["bottom"],
    };
    await lumine.workspace.open(other, { location: "bottom", activatePane: false });
    try {
      assert.equal(lumine.workspace.getBottomDock().isVisible(), true);
      assert.equal(main.isTasksPanelVisible(), false);
      await complete("first", 1);
      assert.equal(main.statusElement.dataset.new, "1");
      lumine.workspace.paneForItem(panel).activateItem(panel);
      assert.equal(main.statusNewIndicator.hidden, true);
      assert.equal(main.statusElement.dataset.state, "idle");
    } finally {
      await lumine.workspace.paneForItem(other)?.destroyItem(other, true);
    }
  });

  it("treats Tasks as visible in a split dock even when another pane is active", async () => {
    provider("first");
    await main.ensurePanel().show();
    const otherElement = document.createElement("div");
    const other = {
      getTitle: () => "Other",
      getElement: () => otherElement,
      getDefaultLocation: () => "bottom",
      getAllowedLocations: () => ["bottom"],
    };
    const otherPane = lumine.workspace.paneForItem(main.panel).splitRight({ items: [other] });
    otherPane.activate();
    try {
      assert.equal(lumine.workspace.getBottomDock().getActivePaneItem(), other);
      assert.equal(main.isTasksPanelVisible(), true);
      await complete("first", 1);
      assert.equal(main.statusNewIndicator.hidden, true);
      assert.equal(main.statusElement.dataset.state, "idle");
    } finally {
      otherPane.destroy();
    }
  });

  it("reads only the selected details in a split dock without requiring their pane to be active", async () => {
    provider("first");
    const first = await complete("first", 1);
    const second = await complete();
    const panel = main.ensurePanel();
    panel.showJob(first.id);
    await panel.show();
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusElement.dataset.state, "passed");
    const otherElement = document.createElement("div");
    const other = {
      getTitle: () => "Other",
      getElement: () => otherElement,
      getDefaultLocation: () => "bottom",
      getAllowedLocations: () => ["bottom"],
    };
    const otherPane = lumine.workspace.paneForItem(panel).splitRight({ items: [other] });
    otherPane.activate();
    try {
      assert.equal(main.isTasksPanelVisible(), true);
      assert.equal(lumine.workspace.getBottomDock().getActivePaneItem(), other);

      panel.showJob(second.id);

      assert.equal(lumine.workspace.getBottomDock().getActivePaneItem(), other);
      assert.equal(main.statusNewIndicator.hidden, true);
      const later = await complete("first", 1);
      assert.equal(panel.getSelectedJob(), second);
      assert.equal(main.statusElement.dataset.new, "1");
      assert.equal(main.statusElement.dataset.state, "failed");
      assert.deepEqual(main.manager.getJobs(), [first, second, later]);
    } finally {
      otherPane.destroy();
    }
  });

  it("keeps its icon when disabled and re-enabled without registering another tile", () => {
    const element = main.statusElement;
    lumine.config.set("tasks.statusBar", false);
    assert.equal(tiles().length, 0);
    lumine.config.set("tasks.statusBar", true);
    assert.deepEqual(
      tiles().map((tile) => tile.getItem()),
      [element],
    );
  });

  it("leaves old icon callbacks inert after a new activation starts", async (t) => {
    const oldElement = main.statusElement;
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    const dispatch = t.mock.method(lumine.commands, "dispatch", async () => {});
    oldElement.click();
    oldElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(dispatch.mock.callCount(), 0);
    main.statusElement.click();
    assert.deepEqual(globalThis.callArgs(dispatch), [[main.statusElement, "tasks:toggle"]]);
    assert.equal(tiles().length, 1);
  });

  it("targets the focused history row when a workspace action is dispatched", async () => {
    provider("first");
    const first = main.manager.run({ providerId: "first", filePath: source });
    await started(first);
    children[0].stdout.emit("data", Buffer.from("first output"));
    children[0].emit("close", 0, null);
    await first.completion;
    const second = main.manager.run({ providerId: "first", filePath: source });
    await started(second);
    children[1].stdout.emit("data", Buffer.from("second output"));
    const panel = main.ensurePanel();
    await panel.show();
    const firstRow = panel.rows.get(first.id).element;
    const secondRow = panel.rows.get(second.id).element;
    assert.equal(lumine.commands.canDispatch(firstRow, "tasks:stop"), false);
    assert.equal(lumine.commands.canDispatch(secondRow, "tasks:stop"), true);
    assert.equal(lumine.commands.canDispatch(firstRow, "tasks:clear"), false);
    assert.equal(lumine.commands.canDispatch(firstRow, "tasks:clear-log"), false);
    assert.ok(first.log.getText().includes("first output"));
    assert.ok(second.log.getText().includes("second output"));
    lumine.commands.dispatch(secondRow, "tasks:stop");
    await second.completion;
    assert.equal(second.state, "cancelled");
  });
});
