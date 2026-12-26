const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ipcRenderer } = require("electron");

describe("Tasks workspace integration", () => {
  let main, directory, editor, previousPaths, previousWorkspaceHeight;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    previousWorkspaceHeight = lumine.workspace.getElement().style.height;
    if (lumine.packages.isPackageActive("tasks")) await lumine.packages.deactivatePackage("tasks");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-tasks-"));
    fs.writeFileSync(path.join(directory, "first.txt"), "first\n");
    previousPaths = lumine.project.getPaths();
    lumine.project.setPaths([directory]);
    lumine.config.set("tasks.saveOnBuild", false);
    editor = await lumine.workspace.open(path.join(directory, "first.txt"));
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
  });
  afterEach(async () => {
    const jobs = main.manager.getJobs({ activeOnly: true });
    main.manager.stopAll();
    await Promise.all(jobs.map((job) => job.completion));
    await lumine.packages.deactivatePackage("tasks");
    lumine.workspace.getElement().style.height = previousWorkspaceHeight;
    for (const item of lumine.workspace.getTextEditors())
      if (item.getPath()?.startsWith(directory + path.sep)) item.destroy();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolved).startsWith("tasks-tasks-")
    )
      throw new Error("Unsafe fixture cleanup.");
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  async function configure(targets) {
    fs.mkdirSync(path.join(directory, ".lumine"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, ".lumine/tasks.json"),
      JSON.stringify({ tasks: targets }),
    );
    await main.refreshTargets();
  }
  const target = (name, output) => ({
    name,
    cmd: "node",
    args: ["-e", `process.stdout.write(${JSON.stringify(output)})`],
  });

  async function nativeKey(keyCode) {
    const types = keyCode === "Enter" ? ["keyDown", "char", "keyUp"] : ["keyDown", "keyUp"];
    for (const type of types)
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", { type, keyCode });
    await settleInput();
  }

  async function nativeClick(element) {
    const rect = element.getBoundingClientRect();
    for (const type of ["mouseMove", "mouseDown", "mouseUp"])
      await ipcRenderer.invoke("lumine:window", "sendInputEvent", {
        type,
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        button: "left",
        clickCount: 1,
      });
    await settleInput();
  }

  async function settleInput() {
    for (let frame = 0; frame < 2; frame++)
      await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  function attachPickerControls() {
    const panel = main.ensurePanel();
    panel.element.style.cssText =
      "position:fixed;left:20px;top:40px;width:800px;height:200px;z-index:100000";
    lumine.workspace.getElement().style.height = "400px";
    lumine.workspace.getElement().append(panel.element);
    return panel;
  }

  it("runs actual project commands and keeps their logs separately", async () => {
    await configure([target("First", "one"), target("Second", "two")]);
    const first = await main.runTarget(main.targets[0]);
    await first.completion;
    const second = await main.runTarget(main.targets[1]);
    await second.completion;
    assert.equal(first.stdout, "one");
    assert.equal(second.stdout, "two");
    assert.equal(first.name, "First");
    assert.equal(second.name, "Second");
    assert.deepEqual(main.manager.getLogs(), [second, first]);
    const panel = main.ensurePanel();
    assert.equal(panel.mode, "list");
    panel.selectJob(second);
    assert.equal(panel.getSelectedJob(), second);
  });

  it("runs the confirmed native-picker task immediately without a remembered default", async () => {
    await configure([target("First", "one"), target("Second", "two")]);
    await lumine.commands.dispatch(lumine.workspace.getElement(), "tasks:run-task");
    assert.deepEqual(main.manager.getJobs(), []);
    assert.equal(main.selectListHost.isVisible(), true);
    const picker = main.selectListHost.getModel();
    const chosen = main.targets.find((entry) => entry.name === "Second");
    await picker.selectItemById(chosen.id);
    await picker.confirmSelection();
    const jobs = main.manager.getJobs();
    assert.equal(jobs.length, 1);
    await jobs[0].completion;
    assert.equal(jobs[0].name, "Second");
    assert.equal(jobs[0].stdout, "two");
    assert.equal(main.selectListHost.isVisible(), false);
    await lumine.commands.dispatch(lumine.workspace.getElement(), "tasks:run-task");
    assert.equal(main.selectListHost.isVisible(), true);
    assert.deepEqual(main.manager.getJobs(), jobs);
  });

  it("opens the task picker from the history Run icon and starts only the confirmed task", async () => {
    await configure([target("First", "one"), target("Second", "two")]);
    const panel = main.ensurePanel();
    await panel.show();
    panel.runButton.click();
    await window.conditionPromise(
      () =>
        main.selectListHost?.isVisible() && main.selectListHost.getModel().getItems().length === 2,
      "the task picker to load its choices",
    );
    assert.deepEqual(main.manager.getJobs(), []);
    assert.ok(panel.list.children.length === 0);
    const picker = main.selectListHost.getModel();
    const chosen = main.targets.find((entry) => entry.name === "Second");
    await picker.selectItemById(chosen.id);
    await picker.confirmSelection();
    const [job] = main.manager.getJobs();
    await job.completion;
    assert.equal(job.stdout, "two");
    assert.equal(panel.list.children.length, 1);
    assert.equal(panel.mode, "list");
  });

  it("runs a confirmed picker task without opening Tasks or moving focus from its source", async (t) => {
    await configure([
      {
        name: "Failure",
        cmd: "node",
        args: ["-e", "process.stdout.write('failed output');process.exitCode=1"],
      },
    ]);
    const dock = lumine.workspace.getBottomDock();
    dock.hide();
    editor.getElement().focus();
    const ensurePanel = t.mock.method(main, "ensurePanel");
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    await picker.selectItemById(main.targets[0].id);
    await picker.confirmSelection();
    const [job] = main.manager.getJobs();
    assert.equal(main.selectListHost.isVisible(), false);
    assert.equal(dock.isVisible(), false);
    assert.equal(ensurePanel.mock.callCount(), 0);
    await job.completion;
    assert.equal(job.state, "failed");
    assert.equal(main.isTasksPanelVisible(), false);
    assert.equal(ensurePanel.mock.callCount(), 0);
    assert.equal(main.statusElement.dataset.new, "1");
    assert.equal(main.statusNewIndicator.hidden, false);
    await window.conditionPromise(
      () => editor.getElement().contains(document.activeElement),
      "focus to return to the source after confirming the task",
    );
    assert.deepEqual(main.manager.getJobs(), [job]);
  });

  it("returns pointer-opened pickers to the source without a keyboard ring on their icons", async () => {
    await configure([target("Compile", "done")]);
    const panel = attachPickerControls();
    editor.getElement().focus();
    for (const [button, getHost] of [
      [panel.runButton, () => main.selectListHost],
      [panel.observedButton, () => main.observedList?.selectListHost],
    ]) {
      await nativeClick(button);
      await window.conditionPromise(() => getHost()?.isVisible(), "the picker to open");
      await nativeKey("Escape");
      await window.conditionPromise(
        () => !getHost().isVisible() && editor.getElement().contains(document.activeElement),
        "focus to return to the source after closing a pointer-opened picker",
      );
      assert.equal(button.matches(":focus"), false);
      assert.equal(button.matches(":focus-visible"), false);
    }
    assert.deepEqual(main.manager.getJobs(), []);
  });

  it("preserves keyboard focus and native activation on the picker icons", async () => {
    await configure([target("Compile", "done")]);
    const panel = attachPickerControls();
    for (const [button, getHost, key] of [
      [panel.runButton, () => main.selectListHost, "Space"],
      [panel.observedButton, () => main.observedList?.selectListHost, "Enter"],
    ]) {
      button.focus();
      assert.equal(document.activeElement, button);
      await nativeKey(key);
      await window.conditionPromise(
        () => getHost()?.isVisible(),
        `${button.getAttribute("aria-label")} to open with ${key}`,
        1000,
      );
      await nativeKey("Escape");
      await window.conditionPromise(
        () => !getHost().isVisible() && document.activeElement === button,
        "focus to return to the keyboard-activated picker icon",
      );
      assert.equal(button.matches(":focus-visible"), true);
    }
    assert.deepEqual(main.manager.getJobs(), []);
  });

  it("runs independent targets from one project at the same time", async () => {
    await configure([
      { name: "Watch", cmd: "node", args: ["-e", "setTimeout(()=>{},5000)"] },
      target("Tests", "checked"),
    ]);
    const watch = await main.runTarget(main.targets[0]);
    const tests = await main.runTarget(main.targets[1]);
    await tests.completion;
    assert.notEqual(tests, watch);
    assert.equal(tests.stdout, "checked");
    assert.equal(main.isActive(watch), true);
    watch.stop();
    await watch.completion;
  });

  it("serializes custom commands writing a shared artifact while a separate output can proceed", async () => {
    const cwd = path.join(directory, "out");
    fs.mkdirSync(cwd);
    const pdf = path.join(cwd, "report.pdf");
    const release = path.join(cwd, "release");
    await configure([
      {
        name: "Render",
        cmd: "node",
        args: [
          "-e",
          [
            "const fs = require('node:fs');",
            "fs.appendFileSync('report.pdf', 'render started\\n');",
            "const wait = setInterval(() => {",
            "if (!fs.existsSync('release')) return;",
            "fs.appendFileSync('report.pdf', 'render finished\\n');",
            "clearInterval(wait);",
            "}, 20);",
          ].join(" "),
        ],
        cwd: "out",
        artifacts: [{ path: "report.pdf", kind: "pdf" }],
      },
      {
        ...target("Append", "appended"),
        args: ["-e", "require('node:fs').appendFileSync('report.pdf', 'append finished\\n')"],
        cwd: "out",
        outputLocks: ["report.pdf"],
      },
      {
        ...target("Independent", "ready"),
        cwd: "out",
        outputLocks: ["other.pdf"],
      },
    ]);
    const first = await main.runTarget(main.targets[0]);
    await window.conditionPromise(() => fs.existsSync(pdf), "the first writer to start");
    assert.deepEqual(first.artifacts, [
      { path: pdf, kind: "pdf", sourcePath: path.join(directory, ".lumine", "tasks.json") },
    ]);
    assert.equal(first.plan.artifactScope, undefined);
    const second = await main.runTarget(main.targets[1]);
    const independent = await main.runTarget(main.targets[2]);
    try {
      assert.equal((await independent.completion).state, "passed");
      assert.equal(second.state, "preparing");
      assert.equal(fs.readFileSync(pdf, "utf8"), "render started\n");
    } finally {
      fs.writeFileSync(release, "");
    }
    assert.equal((await first.completion).state, "passed");
    assert.equal((await second.completion).state, "passed");
    assert.equal(
      fs.readFileSync(pdf, "utf8"),
      "render started\nrender finished\nappend finished\n",
    );
    assert.equal(main.manager.getArtifactTarget(pdf), null);
  });

  it("keeps compiler reservations and limits activity to the configured artifacts when possible", async () => {
    const pdf = path.join(directory, "report.pdf");
    const compilerClaim = path.join(directory, "compiler-cache");
    const configClaim = path.join(directory, "config-cache");
    const providerId = "compiler-reservations";
    const registration = main.manager.registerProvider({
      id: providerId,
      name: "Compiler",
      supports: () => false,
      prepare: () => ({ cmd: "node" }),
      getCommandOutputLocks: ({ name }) =>
        name === "Unknown compiler output" ? [{ scope: "profile" }] : [compilerClaim],
    });
    try {
      const owner = { providerId, filePath: editor.getPath() };
      main.manager.associateArtifact(owner, pdf);
      const declaration = {
        artifacts: [{ path: "report.pdf", kind: "pdf" }],
        outputLocks: ["config-cache"],
      };
      await configure([
        { ...target("Exact artifacts", "ok"), ...declaration },
        { ...target("Unknown compiler output", "ok"), ...declaration },
        {
          ...target("Unknown custom output", "ok"),
          ...declaration,
          outputLocks: [{ scope: "profile" }],
        },
      ]);
      const exact = await main.runTarget(main.targets[0]);
      assert.equal((await exact.completion).state, "passed");
      assert.deepEqual(exact.plan.outputLocks, [configClaim, compilerClaim]);
      assert.equal(exact.plan.artifactScope, undefined);
      assert.deepEqual(main.manager.getArtifactTarget(pdf), owner);
      for (const output of main.targets.slice(1)) {
        const job = await main.runTarget(output);
        assert.equal((await job.completion).state, "passed");
        assert.equal(job.plan.artifactScope, "profile");
      }
    } finally {
      registration.dispose();
    }
  });

  it("keeps the first request's substitutions when a duplicate arrives before preparation", async () => {
    await configure([
      {
        name: "Selection",
        cmd: "node",
        args: ["-e", "process.stdout.write(process.argv[1])", "{SELECTION}"],
      },
    ]);
    editor.setText("first second");
    editor.setSelectedBufferRange([
      [0, 0],
      [0, 5],
    ]);
    const first = main.runTarget(main.targets[0]);
    editor.setSelectedBufferRange([
      [0, 6],
      [0, 12],
    ]);
    const duplicate = main.runTarget(main.targets[0]);
    const job = await first;
    assert.equal(await duplicate, job);
    await job.completion;
    assert.equal(job.stdout, "first");
  });

  it("rejects target command collisions and retires the previous configuration commands", async () => {
    await configure([{ ...target("Custom", "custom"), commandName: "tasks:custom-task" }]);
    const element = lumine.workspace.getElement();
    assert.equal(lumine.commands.canDispatch(element, "tasks:custom-task"), true);
    await configure([{ ...target("Reserved", "bad"), commandName: "tasks:stop" }]);
    assert.deepEqual(main.targets, []);
    assert.equal(lumine.commands.canDispatch(element, "tasks:custom-task"), false);
  });

  it("keeps an explicitly dispatched target and substitutions while its editor save waits", async () => {
    await configure([
      {
        name: "Snapshot",
        cmd: "node",
        args: ["-e", "process.stdout.write(process.argv[1])", "{FILE_ACTIVE}"],
      },
      target("Other", "other"),
    ]);
    lumine.config.set("tasks.saveOnBuild", true);
    let release,
      waiting = false;
    const saved = new Promise((resolve) => {
      release = resolve;
    });
    const lease = editor.getBuffer().onWillSave(() => {
      waiting = true;
      return saved;
    });
    editor.setText("modified");
    const requestedTarget = main.targets[0];
    const pending = main.runTarget(requestedTarget);
    try {
      while (!waiting) await new Promise((resolve) => setTimeout(resolve, 0));
      const other = main.targets[1];
      await configure([other, main.targets[0]]);
      fs.writeFileSync(path.join(directory, "second.txt"), "second");
      await lumine.workspace.open(path.join(directory, "second.txt"));
      release();
      const job = await pending;
      await job.completion;
      assert.equal(job.name, "Snapshot");
      assert.equal(job.stdout, editor.getPath());
    } finally {
      release();
      lease.dispose();
    }
  });

  it("keeps pending source saves owned by the activation that requested them", async (t) => {
    await configure([target("Saved", "saved")]);
    lumine.config.set("tasks.saveOnBuild", true);
    editor.setText("modified");
    let releaseOld, releaseCurrent;
    const oldSave = new Promise((resolve) => {
      releaseOld = resolve;
    });
    const currentSave = new Promise((resolve) => {
      releaseCurrent = resolve;
    });
    t.mock.method(
      editor,
      "save",
      (
        (values) => () =>
          values.shift()
      )([oldSave, currentSave]),
    );
    const retiredManager = main.manager;
    const stale = main.runTarget(main.targets[0]);
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    await main.refreshTargets();
    const currentManager = main.manager;
    const pending = main.runTarget(main.targets[0]);
    let currentSettled = false;
    pending.then(() => {
      currentSettled = true;
    });
    try {
      releaseOld();
      assert.equal(await stale, null);
      assert.deepEqual(retiredManager.getJobs(), []);
      assert.deepEqual(currentManager.getJobs(), []);
      assert.equal(currentSettled, false);
      releaseCurrent();
      const job = await pending;
      await job.completion;
      assert.equal(job.state, "passed");
      assert.equal(job.stdout, "saved");
      assert.deepEqual(currentManager.getJobs(), [job]);
    } finally {
      releaseOld();
      releaseCurrent();
    }
  });

  it("shares one pre-build write across split views and concurrent targets", async (t) => {
    await configure([target("One", "one"), target("Two", "two")]);
    lumine.config.set("tasks.saveOnBuild", true);
    const split = editor.copy();
    lumine.workspace.paneForItem(editor).splitRight({ items: [split] });
    const buffer = editor.getBuffer();
    editor.setText("modified");
    const writing = Promise.withResolvers();
    const save = t.mock.method(
      buffer,
      "save",
      (
        (value) => () =>
          value
      )(writing.promise),
    );
    const run = t.mock.method(main.manager, "run", () => "started");
    const pending = main.targets.map((task) => main.runTarget(task));
    try {
      assert.equal(save.mock.callCount(), 1);
      assert.equal(run.mock.callCount(), 0);
      split.destroy();
      writing.resolve();
      assert.deepEqual(await Promise.all(pending), ["started", "started"]);
      assert.equal(save.mock.callCount(), 1);
    } finally {
      writing.resolve();
      if (!split.isDestroyed()) split.destroy();
    }
  });

  it("rejects a project plan if its source moves while a different file is being saved", async (t) => {
    await configure([{ name: "Run", cmd: "node", args: ["{FILE_ACTIVE}"] }]);
    const otherPath = path.join(directory, "second.txt");
    fs.writeFileSync(otherPath, "old");
    const other = await lumine.workspace.open(otherPath, { activateItem: false });
    other.setText("modified");
    const writing = Promise.withResolvers();
    const save = t.mock.method(
      other,
      "save",
      (
        (value) => () =>
          value
      )(writing.promise),
    );
    const run = t.mock.method(main.manager, "run", () => {});
    lumine.config.set("tasks.saveOnBuild", true);
    const pending = main.runTarget(main.targets[0], { editor });
    assert.equal(save.mock.callCount(), 1);
    const previous = editor.getPath();
    editor.getBuffer().setPath(path.join(directory, "renamed.txt"));
    editor.getBuffer().setPath(previous);
    writing.resolve();
    assert.equal(await pending, null);
    assert.equal(run.mock.callCount(), 0);
  });

  it("queues a newer document revision behind the pending source write", async (t) => {
    const lease = main.manager.registerProvider({
      id: "document",
      name: "Document",
      supports: (file) => file.endsWith(".txt"),
      prepare: () => ({ cmd: "node" }),
    });
    const first = Promise.withResolvers();
    const next = Promise.withResolvers();
    try {
      await main.refreshTargets();
      const task = main.targets.find((candidate) => candidate.providerId === "document");
      lumine.config.set("tasks.saveOnBuild", true);
      const lookup = t.mock.method(lumine.workspace, "getTextEditorsForPath");
      const save = t.mock.method(
        editor,
        "save",
        (
          (values) => () =>
            values.shift()
        )([first.promise, next.promise]),
      );
      const run = t.mock.method(main.manager, "run", () => "started");
      editor.setText("first");
      const earlier = main.runTarget(task);
      editor.setText("next");
      const later = main.runTarget(task);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lookup.mock.calls,
          [editor.getPath(), { exact: true }],
        ),
      );
      assert.equal(save.mock.callCount(), 1);
      first.resolve();
      await window.flushMicrotasks();
      assert.equal(save.mock.callCount(), 2);
      assert.equal(await earlier, "started");
      editor.getBuffer().setPath(path.join(directory, "renamed.txt"));
      next.resolve();
      assert.equal(await later, null);
      assert.equal(run.mock.callCount(), 1);
    } finally {
      first.resolve();
      next.resolve();
      lease.dispose();
    }
  });

  it("includes document providers for standalone files without a project", async () => {
    lumine.project.setPaths([]);
    const lease = main.manager.registerProvider({
      id: "document",
      name: "Document",
      supports: (file) => file.endsWith(".txt"),
      prepare: () => ({ cmd: "node", args: ["-e", "process.stdout.write('standalone')"] }),
    });
    try {
      await main.refreshTargets();
      assert.equal(main.targets.length, 1);
      assert.equal(main.targets[0].providerId, "document");
      const job = await main.runTarget(main.targets[0]);
      await job.completion;
      assert.equal(job.stdout, "standalone");
    } finally {
      lease.dispose();
    }
  });

  it("publishes diagnostics without allowing the linter to mutate service results", async () => {
    const registry = main.consumeLinterRegistry(() => ({
      setAllMessages(messages) {
        if (messages[0]) {
          messages[0].location.position = "mutated";
          messages[0].linterName = "Tasks";
        }
      },
      dispose() {},
    }));
    const lease = main.manager.registerProvider({
      id: "diagnostic",
      name: "Diagnostic",
      supports: () => true,
      prepare: () => ({ cmd: "node", args: ["-e", ""] }),
      collectResult: () => ({
        diagnostics: [
          {
            severity: "error",
            excerpt: "range",
            location: {
              file: editor.getPath(),
              position: [
                [0, 3],
                [1, 1],
              ],
            },
          },
        ],
      }),
    });
    try {
      const job = main.manager.run({ providerId: "diagnostic", filePath: editor.getPath() });
      await job.completion;
      assert.deepEqual(job.diagnostics[0].location.position, [
        [0, 3],
        [1, 1],
      ]);
      assert.equal(job.diagnostics[0].linterName, undefined);
    } finally {
      lease.dispose();
      registry.dispose();
    }
  });

  it("keeps log selection and focus while another active task streams output", async () => {
    await configure([
      target("First", "first"),
      {
        name: "Held",
        cmd: "node",
        args: [
          "-e",
          "console.log('started');setTimeout(()=>console.log('later'),100);setTimeout(()=>{},5000)",
        ],
      },
    ]);
    const first = await main.runTarget(main.targets[0]);
    await first.completion;
    const second = await main.runTarget(main.targets[1]);
    const panel = main.ensurePanel();
    await panel.show();
    panel.selectJob(first);
    editor.getElement().focus();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(panel.getSelectedJob(), first);
    assert.equal(editor.getElement().contains(document.activeElement), true);
    second.stop();
    await second.completion;
  });

  it("reopens the dock with retained logs after closing its tab", async () => {
    await configure([target("Persistent", "retained")]);
    const job = await main.runTarget(main.targets[0]);
    await job.completion;
    const first = main.ensurePanel();
    await first.show();
    await lumine.workspace.paneForItem(first).destroyItem(first, true);
    const panel = main.ensurePanel();
    await panel.show();
    assert.notEqual(panel, first);
    assert.equal(panel.mode, "list");
    panel.selectJob(job);
    assert.ok(panel.getText().includes("retained"));
    assert.deepEqual(main.manager.getJobs(), [job]);
  });

  it("publishes its service synchronously and retires the previous generation", async () => {
    const service = main.provideTasks();
    assert.equal(service, main.manager);
    await lumine.packages.deactivatePackage("tasks");
    assert.equal(service.destroyed, true);
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    assert.notEqual(main.provideTasks(), service);
    assert.equal(service.run({ providerId: "project", filePath: directory }), null);
  });

  it("restores its dock shell before activation without creating another manager", async () => {
    await lumine.packages.deactivatePackage("tasks");
    const panel = main.deserializeTasksPanel();
    const service = main.provideTasks();
    await lumine.workspace.open(panel, { activatePane: false });
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    assert.equal(main.ensurePanel(), panel);
    assert.equal(main.provideTasks(), service);
    assert.equal(panel.getText(), "");
  });
});
