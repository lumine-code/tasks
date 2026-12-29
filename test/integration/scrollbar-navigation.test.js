const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Emitter } = require("lumine");
const { ipcRenderer } = require("electron");

describe("Tasks scrollbar navigation", () => {
  let panel, events, jobs, outputs, manager, controllers, stylesheet, actions, bindings;

  beforeEach(async (t) => {
    lumine.config.set("tasks.scrollToEnd", false);
    bindings = lumine.keymaps.add(
      "tasks-scrollbar-keyboard-spec",
      lumine.keymaps.readKeymap(path.join(__dirname, "../../keymaps/main.json")),
    );
    const TasksPanel = require("../../lib/tasks-panel");
    const TaskOutput = require("../../lib/task-output");
    events = new Emitter();
    const definition = {
      id: "scrollbar-task",
      providerId: "scrollbar-fixture",
      name: "Compile",
      filePath: path.resolve("scrollbar-fixture.source"),
    };
    jobs = Array.from({ length: 24 }, (_, index) => {
      const log = new TaskOutput();
      log.start(definition.name);
      log.append(Array.from({ length: 60 }, (_, line) => `Output ${line}`).join("\n"));
      log.finish("passed");
      return {
        id: String(index),
        targetId: definition.id,
        providerId: definition.providerId,
        filePath: definition.filePath,
        name: definition.name,
        startedAt: index * 1000,
        elapsedTime: 100,
        state: "passed",
        log,
        stop: t.mock.fn(),
      };
    });
    outputs = jobs.map((job) => job.log);
    manager = {
      getTargets: () => [definition],
      getJobs: () => jobs.slice(),
      getActions: () => [],
      onDidChangeTargets: (callback) => events.on("targets", callback),
      onDidChangeJob: (callback) => events.on("change", callback),
      onDidFinishJob: (callback) => events.on("finish", callback),
      onDidChangeProviders: (callback) => events.on("providers", callback),
      removeLog: t.mock.fn(),
    };
    actions = { runTarget: t.mock.fn() };
    panel = new TasksPanel(manager, actions);
    stylesheet = document.createElement("style");
    stylesheet.textContent = fs.readFileSync(path.join(__dirname, "../../styles/main.css"), "utf8");
    document.head.append(stylesheet);
    const fixture = document.createElement("div");
    fixture.style.cssText = "width:1100px;height:320px;position:relative";
    fixture.append(panel.element);
    globalThis.attachToDOM(fixture);
    controllers = [panel.list, panel.output].map((element) =>
      lumine.scrollbars.attach(element, {
        kind: "panel",
        layout: "overlay",
        policy: "hover",
        focusOwner: panel.element,
      }),
    );
    await window.waitForFrames(
      () =>
        controllers[0].publicGeometry?.canScrollVertically &&
        controllers[0].geometry.visible &&
        controllers[1].geometry?.visible === false,
      { description: "the visible history and hidden output scrollports to be measured" },
    );
  });

  afterEach(() => {
    panel?.destroy();
    for (const controller of controllers ?? []) controller.dispose();
    stylesheet?.remove();
    bindings?.dispose();
    document.getSelection().removeAllRanges();
    events?.dispose();
    for (const output of outputs ?? []) output.destroy();
  });

  function row() {
    return panel.list.firstElementChild;
  }

  async function expectActivity(controller) {
    await window.waitForFrames(() => controller.activity?.active, {
      description: "handled navigation to reveal the newly visible scrollport",
    });
    assert.equal(controller.layer.classList.contains("is-revealed"), true);
  }

  async function focusForKeyboard(element) {
    element.focus({ preventScroll: true });
    assert.equal(document.activeElement, element);
  }

  async function key(keyCode, modifiers = [], character = false) {
    for (const type of character ? ["keyDown", "char", "keyUp"] : ["keyDown", "keyUp"])
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode, modifiers });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  async function showOutput() {
    panel.showJob(row().dataset.jobId);
    await window.waitForFrames(() => controllers[1].publicGeometry?.canScrollVertically, {
      description: "the selected log to have measured overflowing content",
    });
    await focusForKeyboard(panel.output);
  }

  it("uses the native middle click only within a single completed history row", async () => {
    const [first, second] = panel.list.children;
    const send = async (type, target) => {
      const rect = target.getBoundingClientRect();
      const x = Math.round(rect.left + 40);
      const y = Math.round(rect.top + rect.height / 2);
      assert.ok(target.contains(document.elementFromPoint(x, y)));
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type,
        x,
        y,
        globalX: x,
        globalY: y,
        button: "middle",
        clickCount: 1,
      });
    };
    await send("mouseDown", first);
    await send("mouseUp", second);
    await send("mouseDown", first);
    await send("mouseUp", first);
    await globalThis.waitForFrames(() => manager.removeLog.mock.callCount() > 0);
    assert.deepEqual(globalThis.callArgs(manager.removeLog), [[first.dataset.jobId]]);
    assert.equal(panel.mode, "list");
  });

  globalThis.itWithDocumentFocus(
    "handles physical history arrows and Enter, including the unchanged first-row boundary",
    async (t) => {
      const rows = [...panel.list.children];
      await focusForKeyboard(panel.list);
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const top = panel.list.scrollTop;

      await key("Down");
      assert.equal(document.activeElement, rows[0]);
      assert.equal(panel.list.scrollTop, top);
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
      await expectActivity(controllers[0]);

      controllers[0].activity.clear();
      reveal.mock.resetCalls();
      await key("Up");
      assert.equal(document.activeElement, rows[0]);
      assert.equal(panel.list.scrollTop, top);
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
      await expectActivity(controllers[0]);

      await key("Down");
      assert.equal(document.activeElement, rows[1]);
      reveal.mock.resetCalls();
      await key("Enter");
      assert.equal(panel.mode, "details");
      assert.equal(panel.selectedJob.id, rows[1].dataset.jobId);
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
      await expectActivity(controllers[1]);
    },
  );

  const logKeys = [
    ["Up", [], -1, "line"],
    ["Down", [], 1, "line"],
    ["PageUp", [], -1, "page"],
    ["PageDown", [], 1, "page"],
    [" ", [], 1, "page"],
    [" ", ["shift"], -1, "page"],
    ["Home", [], -1, "edge"],
    ["End", [], 1, "edge"],
    ...(process.platform === "darwin"
      ? [
          ["Up", ["meta"], -1, "edge"],
          ["Down", ["meta"], 1, "edge"],
        ]
      : [
          ["Home", ["control"], -1, "edge"],
          ["End", ["control"], 1, "edge"],
        ]),
  ];
  for (const [keyCode, modifiers, direction, unit] of logKeys) {
    globalThis.itWithDocumentFocus(
      `scrolls the log and reveals its unchanged boundary for ${[...modifiers, keyCode === " " ? "Space" : keyCode].join("+")}`,
      async (t) => {
        await showOutput();
        const maximum = panel.output.scrollHeight - panel.output.clientHeight;
        panel.output.scrollTop = Math.floor(maximum / 2);
        const start = panel.output.scrollTop;
        controllers[1].activity.clear();
        const reveal = t.mock.method(lumine.scrollbars, "reveal");

        await key(keyCode, modifiers);

        const moved = panel.output.scrollTop;
        if (direction < 0) assert.ok(moved < start);
        else assert.ok(moved > start);
        if (unit === "edge") assert.equal(moved, direction < 0 ? 0 : maximum);
        assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
        await expectActivity(controllers[1]);

        const boundary = direction < 0 ? 0 : maximum;
        panel.output.scrollTop = boundary;
        controllers[1].activity.clear();
        reveal.mock.resetCalls();
        await key(keyCode, modifiers);

        assert.equal(panel.output.scrollTop, boundary);
        assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
        await expectActivity(controllers[1]);
      },
    );
  }

  globalThis.itWithDocumentFocus(
    "keeps physical header activation and source-link Enter separate from history selection",
    async (t) => {
      const header = panel.headers.get("target").button;
      const previousDirection = panel.sortDirection;
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      await focusForKeyboard(header);

      await key("Down");
      assert.equal(document.activeElement, header);
      await key("Enter", [], true);
      assert.notEqual(panel.sortDirection, previousDirection);
      assert.equal(panel.mode, "list");
      assert.equal(reveal.mock.callCount(), 0);

      const selected = jobs.find((job) => job.id === row().dataset.jobId);
      const sourceLink = panel.rows.get(selected.id).sourceLink;
      const open = t.mock.method(lumine.workspace, "open", async () => {});
      await focusForKeyboard(sourceLink);
      await key("Enter");
      assert.deepEqual(globalThis.callArgs(open), [[selected.filePath, { searchAllPanes: true }]]);
      assert.equal(panel.mode, "list");
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
    },
  );

  globalThis.itWithDocumentFocus(
    "leaves log text selection, native copy and details inputs outside navigation activity",
    async (t) => {
      await showOutput();
      const text = panel.output.firstChild.firstChild;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, Math.min(6, text.length));
      document.getSelection().addRange(range);
      const selected = document.getSelection().toString();
      assert.ok(selected.length > 0);
      const reveal = t.mock.method(lumine.scrollbars, "reveal");

      await key("C", [process.platform === "darwin" ? "meta" : "control"]);
      assert.equal(lumine.clipboard.read(), selected);
      assert.equal(document.getSelection().toString(), selected);
      await key("Down", ["shift"]);
      assert.equal(reveal.mock.callCount(), 0);

      const input = document.createElement("input");
      input.value = "native text";
      panel.detailsView.append(input);
      await focusForKeyboard(input);
      input.setSelectionRange(0, 0);
      await key("End");
      assert.equal(input.selectionStart, input.value.length);
      assert.equal(reveal.mock.callCount(), 0);
    },
  );

  globalThis.itWithDocumentFocus(
    "keeps streamed follow-output scrolling quiet without renewing an earlier navigation pulse",
    async (t) => {
      await showOutput();
      lumine.config.set("tasks.scrollToEnd", true);
      const controller = controllers[1];
      controller.activity.clear();
      const reveal = t.mock.method(lumine.scrollbars, "reveal");

      panel.model.append("\nNew streamed output\n");
      await window.waitForFrames(
        () => panel.output.scrollTop === panel.output.scrollHeight - panel.output.clientHeight,
        { description: "follow-output to reveal the actual appended log tail" },
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.ok(panel.output.scrollTop > 0);
      assert.equal(reveal.mock.callCount(), 0);
      assert.equal(controller.activity.active, false);

      await key("End");
      const deadline = controller.activity.deadline;
      panel.model.append("Another streamed output\n");
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
      assert.equal(controller.activity.deadline, deadline);
    },
  );

  for (const command of ["tasks:open-details", "core:confirm"]) {
    it(`reveals the newly visible output once for ${command} without scrolling it`, async (t) => {
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const position = [panel.output.scrollTop, panel.output.scrollLeft];

      await lumine.commands.dispatch(row(), command);

      assert.equal(panel.mode, "details");
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
      await expectActivity(controllers[1]);
      assert.deepEqual([panel.output.scrollTop, panel.output.scrollLeft], position);
    });
  }

  for (const command of ["tasks:back-to-history", "core:cancel"]) {
    it(`reveals the newly visible history once for ${command} without scrolling it`, async (t) => {
      panel.showJob(row().dataset.jobId);
      await window.waitForFrames(
        () => controllers[1].geometry?.visible && controllers[0].geometry?.visible === false,
        { description: "the output and hidden history geometry to settle before returning" },
      );
      const position = [panel.list.scrollTop, panel.list.scrollLeft];
      const reveal = t.mock.method(lumine.scrollbars, "reveal");

      await lumine.commands.dispatch(panel.output, command);

      assert.equal(panel.mode, "list");
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
      await expectActivity(controllers[0]);
      assert.deepEqual([panel.list.scrollTop, panel.list.scrollLeft], position);
    });
  }

  it("reveals the output once when a history row is clicked", async (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal");

    row().click();

    assert.equal(panel.mode, "details");
    assert.deepEqual(globalThis.callArgs(reveal), [[panel.output]]);
    await expectActivity(controllers[1]);
  });

  for (const gesture of ["Enter", "Space", "click"]) {
    const test = gesture === "click" ? it : globalThis.itWithDocumentFocus;
    test(`reveals history once when Back is activated with native ${gesture}`, async (t) => {
      panel.showJob(row().dataset.jobId);
      await window.waitForFrames(
        () => controllers[1].geometry?.visible && controllers[0].geometry?.visible === false,
        { description: "details to settle before activating the native Back button" },
      );
      if (gesture !== "click") {
        await focusForKeyboard(panel.backButton);
      }
      const reveal = t.mock.method(lumine.scrollbars, "reveal");

      if (gesture !== "click") {
        for (const type of ["keyDown", "char", "keyUp"])
          await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
            type,
            keyCode: gesture === "Space" ? " " : "Enter",
          });
      } else panel.backButton.click();

      await window.waitForFrames(() => panel.mode === "list", {
        description: "native Back activation to return to history",
      });
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
      await expectActivity(controllers[0]);
    });
  }

  it("keeps cancellation in history quiet while returning focus to the workspace", async (t) => {
    const activate = t.mock.fn();
    t.mock.method(
      lumine.workspace.getCenter(),
      "getActivePane",
      globalThis.mockResult.value({ activate }),
    );
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

    await lumine.commands.dispatch(panel.list, "core:cancel");

    assert.equal(activate.mock.callCount(), 1);
    assert.equal(panel.mode, "list");
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("does not reveal for empty or invalid history confirmation", async (t) => {
    jobs = [];
    events.emit("change");
    assert.equal(panel.list.children.length, 0);
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

    await lumine.commands.dispatch(panel.list, "core:confirm");
    await lumine.commands.dispatch(panel.list, "tasks:open-details");

    assert.equal(panel.mode, "list");
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("preserves native row links and details input cancellation without activity", async (t) => {
    const sourceLink = panel.rows.get(row().dataset.jobId).sourceLink;
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    assert.equal(lumine.commands.canDispatch(sourceLink, "core:confirm"), false);
    await lumine.commands.dispatch(sourceLink, "core:confirm");
    panel.showJob(row().dataset.jobId);
    const input = document.createElement("input");
    panel.detailsView.append(input);
    assert.equal(lumine.commands.canDispatch(input, "core:cancel"), false);
    await lumine.commands.dispatch(input, "core:cancel");

    assert.equal(panel.mode, "details");
    assert.equal(reveal.mock.callCount(), 0);
  });

  for (const gesture of ["Enter", "click"]) {
    it(`reveals history once when a source link is opened with native ${gesture}`, async (t) => {
      const selected = jobs.find((job) => job.id === row().dataset.jobId);
      const sourceLink = panel.rows.get(selected.id).sourceLink;
      const open = t.mock.method(lumine.workspace, "open", async () => {});
      const reveal = t.mock.method(lumine.scrollbars, "reveal");
      const position = [panel.list.scrollTop, panel.list.scrollLeft];
      sourceLink.focus();

      if (gesture === "Enter")
        sourceLink.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      else sourceLink.click();

      assert.deepEqual(globalThis.callArgs(open), [[selected.filePath, { searchAllPanes: true }]]);
      assert.deepEqual(globalThis.callArgs(reveal), [[panel.list]]);
      await expectActivity(controllers[0]);
      assert.equal(panel.mode, "list");
      assert.equal(panel.getSelectedJob(), null);
      assert.deepEqual([panel.list.scrollTop, panel.list.scrollLeft], position);
    });
  }

  it("does not reveal for a missing source file or a stale source row", async (t) => {
    const selected = jobs[0];
    selected.filePath = null;
    const open = t.mock.method(lumine.workspace, "open", () => {});
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});

    await panel.openSource(selected.id);
    await panel.openSource("removed-job");

    assert.equal(open.mock.callCount(), 0);
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("keeps programmatic view changes and job refreshes quiet", (t) => {
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    panel.showJob(row().dataset.jobId);
    events.emit("change");
    panel.showList();
    events.emit("targets");

    assert.equal(panel.mode, "list");
    assert.equal(reveal.mock.callCount(), 0);
  });

  it("does not reveal for task controls, sorting or clearing history", async (t) => {
    const selected = jobs.find((job) => job.id === row().dataset.jobId);
    selected.state = "running";
    events.emit("change");
    const reveal = t.mock.method(lumine.scrollbars, "reveal", () => {});
    await lumine.commands.dispatch(row(), "tasks:stop-task");
    panel.headers.get("target").button.click();
    panel.runButton.click();
    await lumine.commands.dispatch(panel.list, "tasks:clear-list");

    assert.equal(selected.stop.mock.callCount(), 1);
    assert.ok(manager.removeLog.mock.callCount() > 0);
    assert.equal(reveal.mock.callCount(), 0);
  });
});
