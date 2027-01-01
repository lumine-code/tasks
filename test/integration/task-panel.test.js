const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { Emitter } = require("lumine");
const ACTIVE = new Set(["preparing", "running", "collecting"]);

describe("Tasks execution history and details", () => {
  let manager, targets, jobs, events, panel, TasksPanel, TaskOutput, actions, nextId, stylesheet;
  let contextMenu;
  beforeEach((t) => {
    TasksPanel = require("../../lib/tasks-panel");
    TaskOutput = require("../../lib/task-output");
    contextMenu = lumine.contextMenu.add(
      JSON.parse(fs.readFileSync(path.join(__dirname, "../..", "menus", "main.json"), "utf8"))[
        "context-menu"
      ],
    );
    events = new Emitter();
    targets = [];
    jobs = [];
    nextId = 0;
    manager = {
      getTargets: () => targets.slice(),
      getJobs: () => jobs.slice(),
      getActions: (job) => (ACTIVE.has(job.state) ? [] : job.actions || []),
      runAction: t.mock.fn(async () => true),
      onDidChangeTargets: (callback) => events.on("targets", callback),
      onDidChangeJob: (callback) => events.on("change", callback),
      onDidFinishJob: (callback) => events.on("finish", callback),
      onDidChangeProviders: (callback) => events.on("providers", callback),
      removeLog: t.mock.fn((id) => {
        const index = jobs.findIndex((job) => job.id === id);
        if (index < 0 || ACTIVE.has(jobs[index].state)) return false;
        const [job] = jobs.splice(index, 1);
        job.log.destroy();
        events.emit("change", job);
        return true;
      }),
    };
    actions = {
      runTarget: t.mock.fn(async (target) => addJob(t, target)),
    };
    lumine.config.set("tasks.maxOutputLines", 10000);
    lumine.config.set("tasks.scrollToEnd", true);
  });
  afterEach(() => {
    panel?.destroy();
    contextMenu.dispose();
    stylesheet?.remove();
    events.dispose();
    for (const job of jobs) job.log.destroy();
  });
  function target(name) {
    const definition = {
      id: "target:" + name,
      providerId: "fixture:" + name,
      name,
      filePath: path.resolve(name.toLowerCase() + ".source"),
      source: ".lumine/tasks.json",
    };
    targets.push(definition);
    events.emit("targets");
    return definition;
  }
  function addJob(
    t,
    definition,
    state = "running",
    text = `${definition.name} output\n`,
    startedAt = nextId * 1000,
  ) {
    const job = {
      id: String(++nextId),
      targetId: definition.id,
      providerId: definition.providerId,
      name: definition.name,
      state,
      filePath: definition.filePath,
      startedAt,
      elapsedTime: nextId * 100,
      log: new TaskOutput(),
      stop: t.mock.fn(),
    };
    job.log.start(definition.name);
    if (text) job.log.append(text);
    if (!ACTIVE.has(state)) job.log.finish(state);
    jobs.push(job);
    events.emit("change", job);
    return job;
  }
  function openPanel() {
    panel = new TasksPanel(manager, actions);
    globalThis.attachToDOM(panel.element);
    return panel;
  }
  const rowIds = () => [...panel.list.children].map((row) => row.dataset.jobId);
  const tooltipTitle = (element) => {
    const [tooltip] = lumine.tooltips.findTooltips(element);
    const content = document.createElement("div");
    content.innerHTML = tooltip.getTitle();
    content.querySelector(".key-bindings")?.remove();
    return content.textContent.trim();
  };

  it("keeps potential targets out of history and adds accepted preparations immediately", (t) => {
    const definition = target("Compile");
    target("Never run");
    openPanel();
    assert.equal(panel.list.children.length, 0);
    assert.equal(panel.listEmpty.hidden, false);
    assert.equal(panel.element.classList.contains("tab-content-separated"), true);
    assert.equal(
      panel.listEmpty.querySelector("background-tips > ul.background-message.centered > li")
        .textContent,
      "No build executions",
    );
    assert.equal(panel.heading.hidden, true);
    const job = addJob(t, definition, "preparing", "");
    assert.equal(panel.list.children.length, 1);
    assert.deepEqual(rowIds(), [job.id]);
    assert.equal(panel.rows.get(job.id).state.textContent, "Preparing");
    assert.equal(panel.mode, "list");
    assert.equal(panel.element.classList.contains("tab-content-separated"), true);
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(panel.title.textContent, "");
    assert.equal(panel.title.hidden, true);
    assert.equal(panel.detailsView.hidden, true);
  });
  it("keeps every execution of the same target as its own row", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "passed");
    const second = addJob(t, definition, "failed");
    openPanel();
    assert.deepEqual(rowIds(), [second.id, first.id]);
    assert.equal(panel.rows.get(first.id).state.textContent, "Passed");
    assert.equal(panel.rows.get(second.id).state.textContent, "Failed");
    assert.equal(panel.element.querySelector(".tasks-target-activate"), null);
    assert.deepEqual(
      [...panel.headers.keys()],
      ["status", "started", "duration", "target", "source"],
    );
    assert.deepEqual(
      [...panel.rows.get(first.id).element.children].map((cell) => cell.className),
      [
        "tasks-run-state",
        "tasks-run-started",
        "tasks-run-duration",
        "tasks-run-name",
        "tasks-run-source",
      ],
    );
  });

  it("updates rerun availability without rebuilding execution history when targets change", (t) => {
    const definition = target("Compile");
    const job = addJob(t, definition, "passed");
    openPanel();
    const render = t.mock.method(panel, "jobRow");
    target("Other");
    panel.selectJob(job);
    assert.equal(panel.rerunButton.disabled, false);
    targets = [];
    events.emit("targets");
    assert.equal(panel.rerunButton.disabled, true);
    assert.equal(render.mock.callCount(), 0);
  });

  it("updates only active durations on a normal tick and pauses behind a closed dock", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100000 });
    const definition = target("Compile");
    addJob(t, definition, "passed");
    const job = addJob(t, definition, "running", "", Date.now());
    globalThis.attachToDOM(lumine.workspace.getElement());
    panel = new TasksPanel(manager, actions);
    panel.show();
    const dock = lumine.workspace.paneContainerForItem(panel);
    const duration = panel.rows.get(job.id).duration;
    const render = t.mock.method(panel, "jobRow");
    t.mock.timers.tick(1000);
    assert.equal(duration.textContent, "1.0 s");
    assert.equal(render.mock.callCount(), 0);

    dock.hide();
    t.mock.timers.tick(2000);
    assert.equal(duration.textContent, "1.0 s");
    assert.equal(panel.timer, null);
    dock.show();
    assert.equal(duration.textContent, "3.0 s");
    t.mock.timers.tick(1000);
    assert.equal(duration.textContent, "4.0 s");
    assert.equal(render.mock.callCount(), 0);
  });

  it("keeps a clean history on return and applies hidden changes on the next reveal", (t) => {
    const definition = target("Compile");
    for (let i = 0; i < 30; i++) addJob(t, definition, "passed");
    globalThis.attachToDOM(lumine.workspace.getElement());
    panel = new TasksPanel(manager, actions);
    panel.show();
    panel.list.style.cssText = "display:block;height:100px;overflow:auto";
    panel.list.scrollTop = 120;
    const scrollTop = panel.list.scrollTop;
    assert.ok(scrollTop > 0);
    const pane = lumine.workspace.paneForItem(panel);
    const other = {
      element: document.createElement("div"),
      getTitle: () => "Other",
      getAllowedLocations: () => ["bottom"],
    };
    pane.addItem(other);
    const original = rowIds();
    const lastRow = panel.list.lastElementChild;
    const sort = t.mock.method(panel, "sortedJobs");
    const update = t.mock.method(panel, "update");
    pane.activateItem(other);
    pane.activateItem(panel);
    assert.equal(panel.list.scrollTop, scrollTop);
    assert.equal(sort.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 0);

    pane.activateItem(other);
    const failed = addJob(t, definition, "failed");
    const passed = addJob(t, definition, "passed");
    assert.deepEqual(rowIds(), original);
    pane.activateItem(panel);
    assert.deepEqual(rowIds(), [passed.id, failed.id, ...original]);
    assert.ok(panel.list.lastElementChild === lastRow, "retained the original execution row");
    assert.equal(sort.mock.callCount(), 1);
    assert.equal(update.mock.callCount(), 1);
  });

  it("resorts elapsed durations immediately on reveal", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100000 });
    const definition = target("Compile");
    const done = addJob(t, definition, "passed");
    const running = addJob(t, definition, "running", "", Date.now());
    globalThis.attachToDOM(lumine.workspace.getElement());
    panel = new TasksPanel(manager, actions);
    panel.show();
    panel.setSort("duration");
    assert.deepEqual(rowIds(), [running.id, done.id]);
    panel.hide();
    t.mock.timers.tick(2000);
    assert.deepEqual(rowIds(), [running.id, done.id]);
    panel.show();
    assert.deepEqual(rowIds(), [done.id, running.id]);
  });
  it("sorts every visible column in both directions with accessible indicators", (t) => {
    const first = addJob(t, target("Zulu"), "passed", "", 1000);
    const second = addJob(t, target("Alpha"), "failed", "", 2000);
    openPanel();
    assert.deepEqual(rowIds(), [second.id, first.id]);
    assert.equal(panel.headers.get("started").cell.getAttribute("aria-sort"), "descending");
    for (const [column, ascending] of [
      ["status", [second.id, first.id]],
      ["target", [second.id, first.id]],
      ["source", [second.id, first.id]],
      ["started", [first.id, second.id]],
      ["duration", [first.id, second.id]],
    ]) {
      const header = panel.headers.get(column);
      header.button.click();
      assert.equal(header.cell.getAttribute("aria-sort"), "ascending");
      assert.equal(header.cell.scope, "col");
      assert.equal(header.button.matches("button.data-table-sort[type='button']"), true);
      assert.equal(header.button.textContent, header.label);
      assert.deepEqual(rowIds(), ascending);
      header.button.click();
      assert.equal(header.cell.getAttribute("aria-sort"), "descending");
      assert.deepEqual(rowIds(), ascending.slice().reverse());
    }
  });
  it("keeps sorting on native header buttons separate from execution actions", async (t) => {
    const first = addJob(t, target("Zulu"), "passed");
    const second = addJob(t, target("Alpha"), "passed");
    openPanel();
    const header = panel.headers.get("target");
    header.button.focus();
    for (const command of ["core:confirm", "core:move-up", "core:move-down", "tasks:open-details"])
      assert.equal(lumine.commands.canDispatch(header.button, command), false);
    await lumine.commands.dispatch(header.button, "core:confirm");
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    header.button.click();
    assert.deepEqual(rowIds(), [second.id, first.id]);
    assert.equal(document.activeElement, header.button);
    header.button.click();
    assert.deepEqual(rowIds(), [first.id, second.id]);
    assert.equal(document.activeElement, header.button);
    assert.equal(actions.runTarget.mock.callCount(), 0);
  });
  it("breaks equal start times by creation order independently of the job ID text", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "passed", "", 1000);
    const second = addJob(t, definition, "passed", "", 1000);
    first.id = "tasks-10";
    second.id = "tasks-2";
    openPanel();
    assert.deepEqual(rowIds(), [second.id, first.id]);
  });

  it("preserves the focused execution when live duration sorting changes its position", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100000 });

    const definition = target("Compile");
    const running = addJob(t, definition, "running", "", Date.now());
    const complete = addJob(t, definition, "passed", "", Date.now() - 10000);
    complete.elapsedTime = 1000;
    openPanel();
    panel.setSort("duration");
    const row = panel.rows.get(running.id).element;
    row.focus();
    assert.deepEqual(rowIds(), [running.id, complete.id]);
    t.mock.timers.tick(2000);
    assert.deepEqual(rowIds(), [complete.id, running.id]);
    assert.equal(document.activeElement, row);
  });

  it("restores the history sort and scroll position after inspecting an execution", (t) => {
    const definition = target("Compile");
    for (let index = 0; index < 30; index++) addJob(t, definition, "passed");
    openPanel();
    stylesheet = document.createElement("style");
    stylesheet.textContent = fs.readFileSync(
      path.join(__dirname, "../..", "styles", "main.css"),
      "utf8",
    );
    document.head.append(stylesheet);
    panel.element.style.height = "180px";
    panel.element.style.width = "800px";
    panel.setSort("duration");
    assert.ok(panel.list.scrollHeight > panel.list.clientHeight);
    panel.list.scrollTop = 120;
    const scroll = panel.list.scrollTop;
    assert.ok(scroll > 0);
    panel.rows.get(jobs[12].id).element.click();
    addJob(t, definition, "passed");
    panel.backButton.click();
    assert.equal(panel.sortBy, "duration");
    assert.equal(panel.sortDirection, "ascending");
    assert.equal(panel.list.scrollTop, scroll);
  });

  it("opens the exact clicked execution and returns with Back without starting a task", (t) => {
    const definition = target("Inspect");
    const earlier = addJob(t, definition, "failed", "earlier failure\n");
    addJob(t, definition, "passed", "newer output\n");
    openPanel();
    const row = panel.rows.get(earlier.id);
    row.element.click();
    assert.equal(panel.mode, "details");
    assert.equal(panel.element.classList.contains("tab-content-separated"), false);
    assert.equal(panel.getSelectedJob(), earlier);
    assert.equal(panel.output.textContent, "earlier failure\n");
    assert.equal(panel.title.textContent, "Inspect");
    assert.equal(panel.element.querySelector("select"), null);
    assert.equal(actions.runTarget.mock.callCount(), 0);
    assert.equal(panel.backButton.textContent, "Back");
    assert.equal(document.activeElement, panel.backButton);
    panel.backButton.click();
    assert.equal(panel.mode, "list");
    assert.equal(panel.element.classList.contains("tab-content-separated"), true);
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(document.activeElement, panel.list);
    assert.equal(row.element.matches(":focus"), false);
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(actions.runTarget.mock.callCount(), 0);
  });
  it("opens the clicked source link without opening details or running a task", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    const row = panel.rows.get(job.id);
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    assert.equal(row.source.querySelector("a"), row.sourceLink);
    assert.equal(row.sourceLink.getAttribute("aria-label"), job.filePath);
    row.sourceLink.click();
    assert.deepEqual(globalThis.callArgs(open), [[job.filePath, { searchAllPanes: true }]]);
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(actions.runTarget.mock.callCount(), 0);
    manager.removeLog(job.id);
    row.sourceLink.click();
    assert.equal(open.mock.callCount(), 1);
  });

  it("keeps history cells and headers free of hover titles while retaining accessible labels", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    job.filePath = path.join(
      path.resolve("example"),
      "long-directory-".repeat(10),
      "compile.source",
    );
    openPanel();
    panel.setSort("target");
    events.emit("change", job);
    assert.equal(
      panel.listView.querySelector(".tasks-run-list [title], th[title], .data-table-sort[title]"),
      null,
    );
    const row = panel.rows.get(job.id);
    assert.ok(row.element.getAttribute("aria-label").includes("Compile"));
    assert.equal(row.sourceLink.getAttribute("aria-label"), job.filePath);
    assert.equal(panel.headers.get("target").cell.getAttribute("aria-sort"), "ascending");
    assert.equal(panel.runButton.getAttribute("aria-label"), "Run task");
    assert.equal(tooltipTitle(panel.runButton), "Run task…");
    assert.equal(tooltipTitle(panel.observedButton), "Observed documents…");
    assert.equal(tooltipTitle(panel.clearListButton), "Clear list (completed executions)");
    assert.equal(tooltipTitle(panel.listMuteButton), "Mute task notifications");
    assert.equal(tooltipTitle(panel.muteButton), "Mute task notifications");
    for (const [status, input] of panel.statusFilters)
      assert.equal(tooltipTitle(input.parentElement), `Toggle ${status} executions`);
    for (const element of panel.listControls.querySelectorAll("[title]"))
      assert.equal(element.title, "");
    assert.equal(panel.clearListButton.getAttribute("aria-label"), "Clear list");
    assert.equal(
      panel.statusFilters.get("running").getAttribute("aria-label"),
      "Show running executions",
    );
  });

  it("opens a source link with Enter and preserves link focus through live updates", async (t) => {
    const definition = target("Compile");
    const job = addJob(t, definition);
    openPanel();
    const row = panel.rows.get(job.id);
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    row.sourceLink.focus();
    addJob(t, definition, "passed");
    panel.setSort("duration");
    assert.equal(document.activeElement, row.sourceLink);
    assert.equal(lumine.commands.canDispatch(row.sourceLink, "core:confirm"), false);
    await lumine.commands.dispatch(row.sourceLink, "core:confirm");
    row.sourceLink.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.deepEqual(globalThis.callArgs(open), [[job.filePath, { searchAllPanes: true }]]);
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
  });

  it("keeps source labels without a file as plain text", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    job.filePath = null;
    job.source = "Compiler";
    openPanel();
    const row = panel.rows.get(job.id);
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    assert.equal(row.source.textContent, "Compiler");
    assert.equal(row.source.querySelector("a"), null);
    row.source.click();
    assert.equal(panel.getSelectedJob(), job);
    assert.equal(open.mock.callCount(), 0);
  });

  it("keeps the list header hidden while retaining the sortable column headings", () => {
    openPanel();
    assert.equal(panel.heading.hidden, true);
    assert.equal(panel.element.querySelectorAll(".tasks-run-columns th").length, 5);
    assert.equal(panel.element.querySelector(".tasks-run-table").closest("[hidden]"), null);
    assert.equal(actions.runTarget.mock.callCount(), 0);
    assert.equal(panel.mode, "list");
    panel.focus();
    assert.equal(document.activeElement, panel.element);
  });
  it("places the status filters and icon actions at the end of the Source column header", () => {
    openPanel();
    const source = panel.headers.get("source");
    assert.deepEqual([...source.cell.children], [source.button, panel.listControls]);
    assert.deepEqual(
      [...panel.listControls.children],
      [
        panel.runButton,
        panel.clearListButton,
        panel.observedButton,
        panel.listMuteButton,
        panel.filterGroup,
      ],
    );
    assert.deepEqual([...panel.statusFilters.keys()], ["running", "passed", "failed", "cancelled"]);
    for (const input of panel.statusFilters.values()) {
      assert.equal(input.type, "checkbox");
      assert.equal(input.checked, true);
      assert.ok(input.getAttribute("aria-label"));
    }
    assert.equal(panel.runButton.classList.contains("icon-playback-play"), true);
    assert.equal(panel.clearListButton.classList.contains("icon-x"), true);
    assert.equal(panel.clearListButton.disabled, true);
    assert.equal(panel.runButton.disabled, false);
    assert.equal(panel.listMuteButton.textContent, "");
    assert.equal(
      panel.listMuteButton.matches(".tasks-list-action.native-key-bindings.icon.icon-unmute"),
      true,
    );
    assert.equal(panel.muteButton.matches("button.btn.icon.is-icon-only:empty"), true);
    assert.equal(panel.listMuteButton.getAttribute("aria-pressed"), "false");
    assert.deepEqual(
      [...panel.toolbar.children],
      [
        panel.stopButton,
        panel.toggleLogButton,
        panel.copyButton,
        panel.removeButton,
        panel.providerActions,
        panel.muteButton,
        panel.rerunButton,
      ],
    );
  });
  it("keeps both notification controls synchronized with the owner's local mute state", (t) => {
    actions.muted = true;
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    for (const button of [panel.listMuteButton, panel.muteButton]) {
      assert.equal(button.textContent, "");
      assert.equal(button.classList.contains("icon-mute"), true);
      assert.equal(button.classList.contains("icon-unmute"), false);
      assert.equal(button.classList.contains("selected"), true);
      assert.equal(button.getAttribute("aria-pressed"), "true");
      assert.equal(button.getAttribute("aria-label"), "Unmute task notifications");
      assert.equal(tooltipTitle(button), "Unmute task notifications");
      const [tooltip] = lumine.tooltips.findTooltips(button);
      assert.equal(tooltip.options.keyBindingCommand, "tasks:toggle-mute");
    }
    panel.selectJob(job);
    assert.equal(panel.muteButton.hidden, false);
    panel.setMuted(false);
    panel.showList();
    for (const button of [panel.listMuteButton, panel.muteButton]) {
      assert.equal(button.classList.contains("icon-mute"), false);
      assert.equal(button.classList.contains("icon-unmute"), true);
      assert.equal(button.classList.contains("selected"), false);
      assert.equal(button.getAttribute("aria-pressed"), "false");
      assert.equal(button.getAttribute("aria-label"), "Mute task notifications");
      assert.equal(tooltipTitle(button), "Mute task notifications");
    }
    assert.equal(panel.muteButton.hidden, true);
  });
  it("dispatches the shared mute command once per button without changing preferences", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    const dispatch = t.mock.method(panel, "dispatch", () => {});
    const setConfig = t.mock.method(lumine.config, "set", () => {});
    panel.listMuteButton.click();
    panel.selectJob(job);
    panel.muteButton.click();
    assert.deepEqual(globalThis.callArgs(dispatch), [["tasks:toggle-mute"], ["tasks:toggle-mute"]]);
    assert.equal(panel.muted, false);
    assert.equal(setConfig.mock.callCount(), 0);
    assert.equal(actions.runTarget.mock.callCount(), 0);
    const buttons = [panel.listMuteButton, panel.muteButton];
    panel.destroy();
    panel.setMuted(true);
    for (const button of buttons) button.click();
    assert.equal(dispatch.mock.callCount(), 2);
    for (const button of buttons) assert.equal(button.getAttribute("aria-pressed"), "false");
  });
  it("filters all running phases together and toggles terminal statuses without deleting logs", (t) => {
    const definition = target("Compile");
    const executions = new Map(
      ["preparing", "running", "collecting", "passed", "failed", "cancelled"].map((state) => [
        state,
        addJob(t, definition, state),
      ]),
    );
    openPanel();
    assert.equal(panel.list.children.length, 6);
    panel.statusFilters.get("running").click();
    assert.deepEqual(
      rowIds(),
      ["cancelled", "failed", "passed"].map((state) => executions.get(state).id),
    );
    panel.statusFilters.get("failed").click();
    assert.deepEqual(rowIds(), [executions.get("cancelled").id, executions.get("passed").id]);
    panel.setSort("status");
    panel.statusFilters.get("running").click();
    assert.equal(panel.list.children.length, 5);
    assert.ok(!rowIds().includes(executions.get("failed").id));
    panel.statusFilters.get("failed").click();
    assert.equal(panel.list.children.length, 6);
    assert.equal(manager.getJobs().length, 6);
    assert.equal(manager.removeLog.mock.callCount(), 0);
    for (const job of executions.values()) assert.equal(job.log.destroyed, false);
    assert.equal(actions.runTarget.mock.callCount(), 0);
  });
  it("keeps a displayed execution open when it finishes into a hidden status", (t) => {
    const job = addJob(t, target("Compile"), "preparing");
    openPanel();
    panel.statusFilters.get("passed").click();
    panel.showJob(job.id);
    job.state = "passed";
    job.log.finish("passed");
    events.emit("finish", job);
    assert.equal(panel.mode, "details");
    assert.equal(panel.getSelectedJob(), job);
    assert.ok(panel.output.textContent.includes("Compile output"));
    panel.backButton.click();
    assert.equal(panel.mode, "list");
    assert.equal(panel.statusFilters.get("passed").checked, false);
    assert.equal(panel.list.children.length, 0);
    assert.equal(panel.listEmptyTitle.textContent, "No matching build executions");
    assert.equal(panel.clearListButton.disabled, false);
    panel.statusFilters.get("passed").click();
    assert.deepEqual(rowIds(), [job.id]);
  });
  it("updates the filtered list as executions change status without moving filter focus", (t) => {
    const job = addJob(t, target("Compile"));
    openPanel();
    const toggle = panel.statusFilters.get("running");
    toggle.focus();
    toggle.click();
    assert.equal(panel.listEmptyTitle.textContent, "No matching build executions");
    assert.equal(document.activeElement, toggle);
    job.state = "failed";
    job.log.finish("failed");
    events.emit("finish", job);
    assert.deepEqual(rowIds(), [job.id]);
    assert.equal(document.activeElement, toggle);
    assert.equal(panel.rows.get(job.id).state.textContent, "Failed");
  });
  it("clears all completed history including hidden rows and preserves running phases", (t) => {
    const definition = target("Compile");
    const active = ["preparing", "running", "collecting"].map((state) =>
      addJob(t, definition, state),
    );
    const complete = ["passed", "failed", "cancelled"].map((state) => addJob(t, definition, state));
    openPanel();
    panel.statusFilters.get("failed").click();
    assert.equal(panel.clearListButton.disabled, false);
    assert.equal(lumine.commands.canDispatch(panel.element, "tasks:clear-list"), true);
    const sort = t.mock.method(panel, "sortedJobs");
    panel.clearListButton.click();
    assert.equal(sort.mock.callCount(), 1);
    assert.deepEqual(
      globalThis.callArgs(manager.removeLog).map(([id]) => id),
      complete.map((job) => job.id),
    );
    assert.deepEqual(manager.getJobs(), active);
    assert.deepEqual(rowIds(), active.map((job) => job.id).reverse());
    for (const job of complete) assert.equal(job.log.destroyed, true);
    for (const job of active) {
      assert.equal(job.log.destroyed, false);
      assert.equal(job.stop.mock.callCount(), 0);
    }
    assert.equal(panel.clearListButton.disabled, true);
    assert.equal(lumine.commands.canDispatch(panel.element, "tasks:clear-list"), false);
    panel.selectJob(active[0]);
    assert.equal(lumine.commands.canDispatch(panel.element, "tasks:clear-list"), false);
  });
  it("shows the empty-history message after clearing every completed execution", (t) => {
    addJob(t, target("Compile"), "failed");
    openPanel();
    panel.clearListButton.click();
    assert.equal(panel.list.children.length, 0);
    assert.equal(panel.listEmpty.hidden, false);
    assert.equal(panel.listEmptyTitle.textContent, "No build executions");
    assert.equal(panel.clearListButton.disabled, true);
    assert.equal(panel.runButton.disabled, false);
  });
  it("refreshes the same source-sorted history without rebuilding cells or resolving paths in each comparison", (t) => {
    const defs = ["Compile", "Lint", "Build", "Check"].map((name) => target(name));
    for (let i = 0; i < 80; i++) addJob(t, defs[(i * 3) % 4], "passed");
    const pathFor = t.mock.method(lumine.project, "relativizePath", (file) => [
      "",
      path.basename(file),
    ]);
    openPanel();
    panel.setSort("source");
    pathFor.mock.resetCalls();
    const observer = new MutationObserver(() => {});
    observer.observe(panel.list, {
      subtree: true,
      attributes: true,
      childList: true,
      characterData: true,
    });
    try {
      const latest = jobs.at(-1),
        first = panel.rows.get(latest.id);
      first.sourceLink.focus();
      observer.takeRecords();
      panel.refreshJobs();
      assert.equal(pathFor.mock.callCount(), defs.length);
      assert.equal(
        observer.takeRecords().length,
        0,
        "unchanged rows must not rewrite text or attributes",
      );
      assert.ok(document.activeElement === first.sourceLink);
      latest.state = "failed";
      const names = [...panel.rows.values()].map((row) => row.name.firstChild);
      panel.refreshJobs();
      assert.ok([...panel.rows.values()].every((row, i) => row.name.firstChild === names[i]));
      assert.equal(first.state.textContent, "Failed");
      assert.equal(first.element.dataset.state, "failed");
      assert.ok(first.element.getAttribute("aria-label").includes("Failed"));
      pathFor.mock.mockImplementation((file) => ["", path.join("nested", path.basename(file))]);
      panel.refreshJobs();
      assert.equal(
        first.sourceLink.textContent,
        path.join("nested", path.basename(latest.filePath)),
      );
      assert.ok(document.activeElement === first.sourceLink);
    } finally {
      observer.disconnect();
    }
  });

  it("keeps a removed history row and its former source link inert after an ID is reused", (t) => {
    const job = addJob(t, target("Original"), "passed");
    openPanel();
    const retired = panel.rows.get(job.id);
    const open = t.mock.method(lumine.workspace, "open", async () => {});
    jobs.splice(jobs.indexOf(job), 1);
    job.log.destroy();
    const newer = addJob(t, target("Latest"), "passed");
    newer.id = job.id;
    panel.refreshJobs();
    retired.sourceLink.click();
    retired.element.click();
    assert.equal(open.mock.callCount(), 0);
    assert.equal(panel.mode, "list");
    const live = panel.rows.get(newer.id);
    assert.ok(live !== retired);
    assert.equal(panel.rows.size, 1);
    live.sourceLink.click();
    assert.equal(open.mock.callCount(), 1);
    live.element.click();
    assert.ok(panel.selectedJob === newer);
  });

  it("keeps command focus in history when the current source link is removed", (t) => {
    const record = addJob(t, target("Before"), "passed");
    openPanel();
    const row = panel.rows.get(record.id);
    row.sourceLink.focus();
    assert.ok(row.sourceLink === document.activeElement);
    const label = row.sourceLink.textContent;
    record.source = label;
    record.filePath = null;
    events.emit("change", record);
    assert.equal(row.source.textContent, label);
    assert.ok(!row.sourceLink.isConnected);
    assert.ok(
      document.activeElement === row.element,
      "detaching the focused link must leave the row active",
    );
  });

  function sizeList() {
    stylesheet = document.createElement("style");
    stylesheet.textContent = fs.readFileSync(
      path.join(__dirname, "../..", "styles", "main.css"),
      "utf8",
    );
    document.head.append(stylesheet);
    panel.element.style.cssText = "height:200px;width:810px";
    assert.ok(panel.list.clientHeight > 0 && panel.list.scrollHeight > panel.list.clientHeight * 4);
  }

  it("keeps the last execution reachable when the theme changes row height", async (t) => {
    const definition = target("Build");
    for (let i = 0; i < 180; i++) addJob(t, definition, "passed");
    openPanel();
    sizeList();
    const port = panel.list;
    for (const height of [42, 28, 36]) {
      port.style.setProperty("--data-table-row-height", height + "px");
      await new Promise(requestAnimationFrame);
      port.scrollTop = port.scrollHeight;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const last = port.lastElementChild.getBoundingClientRect();
      assert.equal(last.height, height);
      assert.ok(
        Math.abs(port.scrollHeight - height * jobs.length) <= 1,
        "offscreen rows retained a previous height",
      );
      assert.ok(
        Math.abs(last.bottom - port.getBoundingClientRect().bottom) <= 1,
        "unreachable last row",
      );
      port.scrollTop = 0;
      await new Promise(requestAnimationFrame);
    }
  });

  it("keeps the scrolled history still while sorting a focused row, including after layout", async (t) => {
    const defs = Array.from({ length: 13 }, (_, i) => target("Build " + i));
    for (let i = 0; i < 180; i++) addJob(t, defs[(i * 7) % 13], "passed");
    openPanel();
    sizeList();
    const port = panel.list;
    const frame = () => new Promise(requestAnimationFrame);
    await frame();
    const height = port.scrollHeight;
    port.scrollTop = 515;
    await frame();
    const top = port.scrollTop;
    assert.ok(top > 100);
    for (const order of ["source", "source", "started"]) {
      const offset = port.getBoundingClientRect().top;
      const row = [...port.children].find((r) => r.getBoundingClientRect().top >= offset + 25);
      assert.ok(row);
      const current = order === "started" ? row.querySelector("a") : row;
      current.focus({ preventScroll: true });
      panel.setSort(order);
      await frame();
      await frame();
      assert.equal(port.scrollTop, top, order + " moved the viewport");
      assert.ok(current === document.activeElement, "lost the active row or link");
      assert.ok(Math.abs(port.scrollHeight - height) <= 1);
      const target = port.getBoundingClientRect();
      assert.ok(port.querySelector(".tasks-run-row"));
      assert.ok(
        [...port.children].some((r) => {
          const box = r.getBoundingClientRect();
          return box.top >= target.top && box.bottom <= target.bottom;
        }),
      );
    }
    const last = port.lastElementChild;
    last.focus({ preventScroll: true });
    panel.moveFocus(1);
    await frame();
    const bounds = port.getBoundingClientRect();
    assert.ok(last === document.activeElement);
    assert.ok(last.getBoundingClientRect().bottom <= bounds.bottom + 1);
    assert.ok(port.scrollTop > top);
  });

  it("does not keep removed details when another execution receives the same ID", (t) => {
    const prior = addJob(t, target("Original"), "passed");
    openPanel();
    panel.showJob(prior.id);
    jobs.splice(jobs.indexOf(prior), 1);
    const next = addJob(t, target("Next"), "passed");
    next.id = prior.id;
    panel.refreshJobs();
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(panel.output.textContent, "");
    prior.log.destroy();
    panel.rows.get(next.id).element.click();
    assert.ok(panel.getSelectedJob() === next);
    assert.ok(panel.output.textContent.includes("Next"));
  });

  it("keeps an explicit focus change made while filtering away the active link", (t) => {
    const first = addJob(t, target("First"), "passed");
    addJob(t, target("Other"), "failed");
    openPanel();
    const input = document.createElement("input");
    globalThis.attachToDOM(input);
    const link = panel.rows.get(first.id).sourceLink;
    link.focus();
    link.addEventListener("blur", () => input.focus(), { once: true });
    panel.setStatusVisible("passed", false);
    assert.ok(document.activeElement === input, "a more recent choice was replaced");
  });

  it("preserves list focus and execution rows through state and output updates", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "preparing", "");
    openPanel();
    const row = panel.rows.get(first.id);
    row.element.focus();
    first.state = "running";
    first.log.append("compiler output\n");
    events.emit("change", first);
    addJob(t, definition);
    assert.equal(panel.rows.get(first.id), row);
    assert.equal(document.activeElement, row.element);
    assert.equal(panel.mode, "list");
    assert.equal(row.element.dataset.state, "running");
  });
  it("streams only the exact selected log while later executions arrive", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "passed");
    const recent = addJob(t, definition);
    openPanel();
    panel.selectJob(first);
    recent.log.append("unselected output", "stderr");
    assert.ok(!panel.output.textContent.includes("unselected output"));
    first.log.append("selected warning", "stderr");
    assert.equal(panel.output.querySelector(".task-output-stderr").textContent, "selected warning");
    addJob(t, definition);
    assert.equal(panel.getSelectedJob(), first);
    assert.equal(panel.list.children.length, 3);
  });
  it("stops, copies and hides only the selected execution without deleting output", (t) => {
    const first = addJob(t, target("First"));
    const second = addJob(t, target("Second"));
    openPanel();
    panel.selectJob(first);
    const copy = t.mock.method(lumine.clipboard, "write", () => {});
    panel.stopButton.click();
    panel.copyButton.click();
    assert.equal(first.stop.mock.callCount(), 1);
    assert.equal(second.stop.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(copy), [[first.log.getText()]]);
    panel.toggleLogButton.click();
    assert.equal(first.log.getText(), "First output\n");
    assert.equal(second.log.getText(), "Second output\n");
    assert.equal(panel.output.hidden, true);
    assert.equal(panel.emptyTitle.textContent, "The log is hidden");
    assert.equal(panel.toggleLogButton.textContent, "Show log");
    assert.equal(tooltipTitle(panel.toggleLogButton), "Show log");
    assert.equal(panel.toggleLogButton.getAttribute("aria-expanded"), "false");
    assert.equal(panel.toggleLogButton.getAttribute("aria-controls"), panel.output.id);
    assert.equal(panel.copyButton.disabled, false);
    first.log.append("more output\n", "stderr");
    assert.equal(panel.output.hidden, true);
    copy.mock.resetCalls();
    panel.copyButton.click();
    assert.deepEqual(globalThis.callArgs(copy), [["First output\nmore output\n"]]);
    panel.toggleLogButton.click();
    assert.equal(panel.output.hidden, false);
    assert.equal(panel.output.textContent, "First output\nmore output\n");
    assert.equal(panel.toggleLogButton.textContent, "Hide log");
    assert.equal(tooltipTitle(panel.toggleLogButton), "Hide log");
    assert.equal(panel.toggleLogButton.getAttribute("aria-expanded"), "true");
    assert.equal(panel.removeLog(), false);
  });

  it("retains each execution's log visibility when navigating details and history", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "passed");
    const second = addJob(t, definition, "failed");
    openPanel();
    panel.selectJob(first);
    panel.toggleLogButton.click();
    panel.backButton.click();
    assert.equal(lumine.commands.canDispatch(panel.list, "tasks:toggle-log"), false);
    panel.selectJob(second);
    assert.equal(panel.output.hidden, false);
    panel.selectJob(first);
    assert.equal(panel.output.hidden, true);
    assert.equal(panel.toggleLogButton.textContent, "Show log");
    assert.equal(first.log.getText(), "Compile output\n");
    assert.equal(second.log.getText(), "Compile output\n");
  });

  it("keeps streaming, trimming and completion working while the log is hidden", (t) => {
    const job = addJob(t, target("Compile"));
    openPanel();
    panel.selectJob(job);
    panel.toggleLogButton.click();
    lumine.config.set("tasks.maxOutputLines", 100);
    job.log.append(Array.from({ length: 120 }, (_, index) => `line ${index}\n`).join(""));
    const retained = job.log.getText();
    assert.ok(!retained.includes("Compile output"));
    assert.ok(retained.includes("line 119"));
    assert.equal(panel.output.hidden, true);
    assert.equal(panel.output.textContent, retained);
    job.state = "passed";
    job.log.finish("passed");
    events.emit("finish", job);
    assert.equal(panel.output.hidden, true);
    assert.equal(panel.copyButton.disabled, false);
    panel.toggleLogButton.click();
    assert.equal(panel.output.hidden, false);
    assert.equal(panel.output.textContent, retained);
    assert.equal(job.log.getText(), retained);
  });

  it("preserves native text selection and stream formatting while trimming a log", (t) => {
    lumine.config.set("tasks.maxOutputLines", 100);
    const job = addJob(t, target("Compile"), "running", "old\nselected\n");
    openPanel();
    panel.selectJob(job);
    const text = panel.output.firstChild.firstChild;
    const selection = document.getSelection();
    selection.setBaseAndExtent(text, 4, text, 12);
    try {
      job.log.append("line\n".repeat(98));
      assert.equal(panel.output.firstChild.firstChild, text);
      assert.equal(text.data.startsWith("selected\n"), true);
      assert.equal(selection.toString(), "selected");
      job.log.append("tail", "stderr");
      assert.equal(panel.output.children.length, 2);
      assert.equal(panel.output.lastChild.className, "task-output-stderr");
      assert.equal(selection.toString(), "selected");
      assert.equal(panel.output.textContent, job.log.getText());
    } finally {
      selection.removeAllRanges();
    }
  });

  it("matches retained text across mixed limits, oversized writes and resets", (t) => {
    lumine.config.set("tasks.maxOutputLines", 100);
    lumine.config.set("tasks.maxOutputCharacters", 1000);
    const job = addJob(t, target("Compile"), "running", "");
    openPanel();
    panel.selectJob(job);
    let expected = "";
    const append = (text, stream) => {
      expected = (expected + text).slice(-1000).split("\n").slice(-100).join("\n");
      job.log.append(text, stream);
      assert.equal(job.log.getText(), expected);
      assert.equal(panel.output.textContent, expected);
    };
    try {
      for (let i = 0; i < 250; i++) append(`line ${i}\n`, i % 2 ? "stdout" : "stderr");
      assert.equal(panel.output.children.length, 99);
      append("a".repeat(900), "command");
      append("z".repeat(1400), "stderr");
      assert.equal(panel.output.children.length, 1);
      assert.equal(panel.output.firstChild.className, "task-output-stderr");
      append("\n".repeat(200), "stderr");
      assert.equal(panel.output.textContent, "\n".repeat(99));
      panel.showList();
      panel.selectJob(job);
      assert.equal(panel.output.textContent, expected);
      job.log.clear();
      assert.equal(panel.output.childElementCount, 0);
      expected = "";
      append("new", "stdout");
    } finally {
      lumine.config.unset("tasks.maxOutputCharacters");
    }
  });

  it("coalesces a stream without repeatedly reading or remounting the retained log", (t) => {
    const job = addJob(t, target("Compile"));
    openPanel();
    panel.selectJob(job);
    const read = t.mock.method(job.log, "getText");
    const remount = t.mock.method(panel.output, "replaceChildren");
    const request = t.mock.method(panel.output.ownerDocument.defaultView, "requestAnimationFrame");
    lumine.config.set("tasks.maxOutputLines", 100);
    for (let i = 0; i < 200; i++) job.log.append("x\n");
    assert.equal(panel.output.childElementCount, 1);
    assert.equal(remount.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 1);
    assert.equal(panel.output.textContent, job.log.getText());
    panel.showList();
    assert.equal(panel.followFrame.pending, false);
  });

  it("waits for output before allowing log hiding and removes destructive clear commands", (t) => {
    const job = addJob(t, target("Compile"), "running", "");
    openPanel();
    panel.selectJob(job);
    assert.equal(panel.toggleLogButton.disabled, true);
    assert.equal(panel.emptyTitle.textContent, "Waiting for output…");
    assert.equal(lumine.commands.canDispatch(panel.output, "tasks:clear-log"), false);
    assert.equal(lumine.commands.canDispatch(panel.output, "tasks:toggle-log"), false);
    job.log.append("ready\n");
    assert.equal(panel.toggleLogButton.disabled, false);
    assert.equal(lumine.commands.canDispatch(panel.output, "tasks:toggle-log"), true);
  });

  it("offers native context actions for the clicked row without opening or selecting it", async (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed", "first output\n");
    const second = addJob(t, definition, "passed", "second output\n");
    openPanel();
    const row = panel.rows.get(first.id);
    panel.rows.get(second.id).element.focus();
    const items = lumine.contextMenu.templateForElement(row.source);
    assert.deepEqual(
      items.filter((item) => item.command?.startsWith("tasks:")).map((item) => item.command),
      [
        "tasks:open-details",
        "tasks:rerun-task",
        "tasks:stop-task",
        "tasks:copy-log",
        "tasks:remove-log",
      ],
    );
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(actions.runTarget.mock.callCount(), 0);
    const copy = t.mock.method(lumine.clipboard, "write", () => {});
    await lumine.commands.dispatch(row.source, "tasks:copy-log");
    assert.deepEqual(globalThis.callArgs(copy), [["first output\n"]]);
    assert.equal(first.log.getText(), "first output\n");
    assert.equal(second.log.getText(), "second output\n");
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:copy-log"), true);
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:clear-log"), false);
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:toggle-log"), false);
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    await lumine.commands.dispatch(row.source, "tasks:open-details");
    assert.equal(panel.getSelectedJob(), first);
    assert.equal(document.activeElement, panel.backButton);
  });

  it("reruns the clicked execution using its current definition and stays in history", async (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed");
    addJob(t, target("Other"), "passed");
    openPanel();
    const row = panel.rows.get(first.id);
    const current = { ...definition, name: "Updated compiler" };
    targets[0] = current;
    events.emit("targets");
    await lumine.commands.dispatch(row.name, "tasks:rerun-task");
    assert.deepEqual(globalThis.callArgs(actions.runTarget), [[current]]);
    assert.equal(panel.mode, "list");
    assert.equal(panel.getSelectedJob(), null);
    assert.equal(panel.list.children.length, 3);
    assert.equal(lumine.commands.canDispatch(row.name, "tasks:rerun-task"), false);
  });

  for (const state of ["preparing", "running", "collecting"])
    it(`stops only the context ${state} execution and disables rerun and removal`, async (t) => {
      const first = addJob(t, target("First"), state);
      const second = addJob(t, target("Second"));
      openPanel();
      const row = panel.rows.get(first.id);
      assert.equal(lumine.commands.canDispatch(row.name, "tasks:stop-task"), true);
      assert.equal(lumine.commands.canDispatch(row.name, "tasks:rerun-task"), false);
      assert.equal(lumine.commands.canDispatch(row.name, "tasks:remove-log"), false);
      await lumine.commands.dispatch(row.name, "tasks:stop-task");
      await lumine.commands.dispatch(row.name, "tasks:remove-log");
      assert.equal(first.stop.mock.callCount(), 1);
      assert.equal(second.stop.mock.callCount(), 0);
      assert.equal(manager.removeLog.mock.callCount(), 0);
      first.state = "passed";
      events.emit("finish", first);
      assert.equal(lumine.commands.canDispatch(row.name, "tasks:stop-task"), false);
      assert.equal(lumine.commands.canDispatch(row.name, "tasks:remove-log"), true);
      await lumine.commands.dispatch(row.name, "tasks:stop-task");
      assert.equal(first.stop.mock.callCount(), 1);
      assert.equal(panel.mode, "list");
    });

  it("removes only the context completed log and ignores a stale menu target", async (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed");
    const second = addJob(t, definition, "passed");
    openPanel();
    const row = panel.rows.get(first.id);
    targets = [];
    events.emit("targets");
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:rerun-task"), false);
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:stop-task"), false);
    assert.equal(lumine.commands.canDispatch(row.source, "tasks:remove-log"), true);
    await lumine.commands.dispatch(row.source, "tasks:remove-log");
    assert.deepEqual(globalThis.callArgs(manager.removeLog), [[first.id]]);
    assert.deepEqual(rowIds(), [second.id]);
    assert.equal(panel.mode, "list");
    panel.selectJob(second);
    const copy = t.mock.method(lumine.clipboard, "write", () => {});
    await lumine.commands.dispatch(row.source, "tasks:copy-log");
    await lumine.commands.dispatch(row.source, "tasks:rerun-task");
    assert.equal(copy.mock.callCount(), 0);
    assert.equal(second.log.getText(), "Compile output\n");
    assert.equal(panel.getSelectedJob(), second);
    assert.equal(actions.runTarget.mock.callCount(), 0);
  });

  it("does not expose row actions on the history background or after panel destruction", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    const commands = [
      "tasks:open-details",
      "tasks:rerun-task",
      "tasks:stop-task",
      "tasks:copy-log",
      "tasks:remove-log",
    ];
    for (const command of commands)
      assert.equal(lumine.commands.canDispatch(panel.list, command), false);
    assert.equal(
      lumine.contextMenu
        .templateForElement(panel.list)
        .some((item) => commands.includes(item.command)),
      false,
    );
    const row = panel.rows.get(job.id).element;
    panel.destroy();
    for (const command of commands) assert.equal(lumine.commands.canDispatch(row, command), false);
  });
  it("removes the middle-clicked completed log without opening details or running a task", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed");
    const second = addJob(t, definition, "passed");
    openPanel();
    const row = panel.rows.get(first.id);
    const down = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
    row.sourceLink.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
    row.sourceLink.dispatchEvent(new MouseEvent("mouseup", { button: 1, bubbles: true }));
    row.sourceLink.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
    row.element.dispatchEvent(new MouseEvent("click", { button: 1, bubbles: true }));
    assert.deepEqual(globalThis.callArgs(manager.removeLog), [[first.id]]);
    assert.deepEqual(rowIds(), [second.id]);
    assert.equal(panel.mode, "list");
    assert.equal(actions.runTarget.mock.callCount(), 0);
    assert.equal(first.stop.mock.callCount(), 0);
  });

  it("keeps logs when a middle-button pan ends over a different execution", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed");
    const second = addJob(t, definition, "passed");
    const running = addJob(t, definition);
    openPanel();
    const row = (job) => panel.rows.get(job.id).element;
    const middle = (target, type) =>
      target.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true, cancelable: true }));
    middle(row(first), "mouseup");
    middle(row(first), "mousedown");
    middle(row(second), "mouseup");
    middle(panel.list, "auxclick");
    middle(row(running), "mousedown");
    running.state = "passed";
    events.emit("change", running);
    middle(row(running), "mouseup");
    middle(row(running), "auxclick");
    assert.equal(manager.removeLog.mock.callCount(), 0);
    assert.deepEqual(rowIds(), [running.id, second.id, first.id]);
  });

  for (const state of ["preparing", "running", "collecting"])
    it(`keeps a middle-clicked ${state} execution without stopping it or opening details`, (t) => {
      const job = addJob(t, target("Compile"), state);
      openPanel();
      const row = panel.rows.get(job.id).element;
      row.dispatchEvent(
        new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }),
      );
      row.dispatchEvent(new MouseEvent("mouseup", { button: 1, bubbles: true }));
      row.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true }));
      row.dispatchEvent(new MouseEvent("click", { button: 1, bubbles: true }));
      assert.equal(manager.removeLog.mock.callCount(), 0);
      assert.equal(job.stop.mock.callCount(), 0);
      assert.equal(actions.runTarget.mock.callCount(), 0);
      assert.deepEqual(rowIds(), [job.id]);
      assert.equal(panel.mode, "list");
    });

  it("leaves non-middle gestures and empty history background defaults unchanged", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    const row = panel.rows.get(job.id).element;
    const left = new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true });
    row.dispatchEvent(left);
    assert.equal(left.defaultPrevented, false);
    const background = new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true });
    panel.list.dispatchEvent(background);
    panel.list.dispatchEvent(new MouseEvent("mouseup", { button: 1, bubbles: true }));
    assert.equal(background.defaultPrevented, false);
    assert.equal(manager.removeLog.mock.callCount(), 0);
  });

  it("removes only the selected completed execution and returns to surviving history", (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "failed");
    const second = addJob(t, definition, "passed");
    openPanel();
    panel.selectJob(first);
    panel.removeButton.click();
    assert.deepEqual(globalThis.callArgs(manager.removeLog), [[first.id]]);
    assert.equal(panel.mode, "list");
    assert.equal(panel.element.classList.contains("tab-content-separated"), true);
    assert.deepEqual(rowIds(), [second.id]);
    assert.equal(panel.showJob(first.id), false);
    assert.equal(panel.getSelectedJob(), null);
  });
  it("allows rerun only through a still-available matching catalog definition", async (t) => {
    const other = target("Other");
    const definition = target("Inspect");
    const job = addJob(t, definition, "failed");
    openPanel();
    panel.selectJob(job);
    targets = [other];
    events.emit("targets");
    assert.equal(panel.output.textContent, "Inspect output\n");
    assert.equal(panel.rerunButton.disabled, true);
    assert.equal(tooltipTitle(panel.rerunButton), "The execution's task is unavailable");
    assert.equal(panel.stopButton.disabled, true);
    assert.equal(panel.copyButton.disabled, false);
    targets.push(definition);
    events.emit("targets");
    assert.equal(panel.rerunButton.disabled, false);
    assert.equal(tooltipTitle(panel.rerunButton), "Run Inspect again");
    const rerun = await panel.rerunTask();
    assert.deepEqual(globalThis.callArgs(actions.runTarget), [[definition]]);
    assert.equal(panel.getSelectedJob(), rerun);
    assert.ok(targets.includes(other));
  });
  it("navigates the displayed sort order and scopes log scrolling away from native inputs", async (t) => {
    const definition = target("Compile");
    const first = addJob(t, definition, "passed");
    const second = addJob(t, definition, "passed");
    openPanel();
    panel.list.focus();
    await lumine.commands.dispatch(panel.list, "core:move-down");
    assert.equal(document.activeElement, panel.rows.get(second.id).element);
    await lumine.commands.dispatch(panel.rows.get(second.id).element, "core:move-down");
    assert.equal(document.activeElement, panel.rows.get(first.id).element);
    await lumine.commands.dispatch(panel.rows.get(first.id).element, "core:confirm");
    assert.equal(panel.getSelectedJob(), first);
    assert.equal(lumine.commands.canDispatch(panel.output, "core:move-down"), true);
    const input = document.createElement("input");
    panel.detailsView.append(input);
    assert.equal(lumine.commands.canDispatch(input, "core:page-down"), false);
    assert.equal(lumine.commands.canDispatch(input, "core:cancel"), false);
    await lumine.commands.dispatch(panel.output, "core:cancel");
    assert.equal(panel.mode, "list");
    assert.equal(document.activeElement, panel.list);
  });
  it("updates active duration without output and stops presentation timers when the view closes", (t) => {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 100000 });

    const job = addJob(t, target("Slow"), "running", "", Date.now());
    openPanel();
    assert.equal(panel.rows.get(job.id).duration.textContent, "0 ms");
    t.mock.timers.tick(1000);
    assert.equal(panel.rows.get(job.id).duration.textContent, "1.0 s");
    panel.selectJob(job);
    assert.ok(panel.summary.textContent.includes("1.0 s"));
    const row = panel.rows.get(job.id).element;
    panel.destroy();
    t.mock.timers.tick(1000);
    assert.ok(row.textContent.includes("1.0 s"));
  });
  it("retains executions when the dock view closes and recreates the history list", (t) => {
    const job = addJob(t, target("Compile"), "passed");
    openPanel();
    panel.selectJob(job);
    const previous = panel;
    const text = panel.output.textContent;
    const controls = [
      ...panel.listControls.querySelectorAll("button, label"),
      ...panel.toolbar.children,
    ];
    panel.destroy();
    for (const control of controls) assert.deepEqual(lumine.tooltips.findTooltips(control), []);
    job.log.append("retained after closing\n");
    assert.equal(previous.output.textContent, text);
    assert.equal(job.log.destroyed, false);
    assert.equal(job.stop.mock.callCount(), 0);
    openPanel();
    assert.equal(panel.mode, "list");
    panel.rows.get(job.id).element.click();
    assert.ok(panel.output.textContent.includes("retained after closing"));
    assert.equal(panel.getURI(), "lumine://tasks");
    assert.deepEqual(panel.serialize(), { deserializer: "tasks/TasksPanel" });
  });
  it("adapts header controls and shows truncation only for the selected execution", (t) => {
    const job = addJob(t, target("Verbose"), "passed");
    job.outputTruncated = true;
    openPanel();
    panel.selectJob(job);
    assert.ok(panel.summary.textContent.includes("Output truncated"));
    assert.equal(panel.copyButton.hidden, false);
    assert.equal(panel.heading.hidden, false);
    assert.equal(panel.rerunButton.hidden, false);
    assert.equal(panel.detailsView.querySelector(".tasks-panel-source"), null);
    assert.equal(panel.title.title, job.filePath);
    panel.showList();
    assert.equal(panel.copyButton.hidden, true);
    assert.equal(panel.stopButton.hidden, true);
    assert.equal(panel.heading.hidden, true);
    assert.equal(panel.rerunButton.hidden, true);
    assert.equal(panel.title.textContent, "");
    assert.equal(panel.title.hidden, true);
  });

  it("shows provider actions for the selected result using native buttons and tooltips", async (t) => {
    const first = addJob(t, target("Compile"), "passed");
    first.actions = [{ id: "open-pdf", label: "Open PDF", description: "Open this result's PDF." }];
    const second = addJob(t, target("Export"), "passed");
    second.actions = [{ id: "open-report", label: "Open Report" }];
    openPanel();
    assert.equal(panel.providerActions.hidden, true);
    panel.selectJob(first);
    const button = panel.providerActions.firstElementChild;
    assert.equal(button.textContent, "Open PDF");
    assert.equal(button.classList.contains("btn"), true);
    assert.equal(tooltipTitle(button), "Open this result's PDF.");
    button.click();
    assert.deepEqual(globalThis.callArgs(manager.runAction), [[first, "open-pdf"]]);
    await Promise.resolve();
    panel.selectJob(second);
    assert.equal(panel.providerActions.textContent, "Open Report");
    assert.deepEqual(lumine.tooltips.findTooltips(button), []);
    button.click();
    assert.equal(manager.runAction.mock.callCount(), 1);
    panel.showList();
    assert.equal(panel.providerActions.childElementCount, 0);
    assert.equal(panel.providerActions.hidden, true);
  });

  it("refreshes result actions on completion and removes retired provider controls", (t) => {
    const job = addJob(t, target("Compile"));
    openPanel();
    panel.selectJob(job);
    assert.equal(panel.providerActions.hidden, true);
    job.state = "passed";
    job.actions = [{ id: "open-pdf", label: "Open PDF" }];
    events.emit("finish", job);
    const button = panel.providerActions.firstElementChild;
    assert.equal(button.textContent, "Open PDF");
    job.log.append("more retained output\n");
    assert.equal(panel.providerActions.firstElementChild, button);
    job.actions = [];
    events.emit("providers");
    assert.equal(panel.providerActions.hidden, true);
    assert.equal(panel.providerActions.childElementCount, 0);
    assert.deepEqual(lumine.tooltips.findTooltips(button), []);
  });
});
