const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
/* global conditionPromise */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CompositeDisposable } = require("lumine");

describe("Tasks target catalog and task identity", () => {
  let main, directory, roots, previousPaths, subscriptions;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    if (lumine.packages.isPackageActive("tasks")) await lumine.packages.deactivatePackage("tasks");
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "tasks-catalog-")));
    roots = [path.join(directory, "first"), path.join(directory, "second")];
    for (const root of roots) {
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, "current.txt"), "Current source.\n");
    }
    previousPaths = lumine.project.getPaths();
    lumine.project.setPaths(roots);
    lumine.config.set("tasks.saveOnBuild", false);
    await lumine.workspace.open(path.join(roots[0], "current.txt"));
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    subscriptions = new CompositeDisposable();
  });

  afterEach(async () => {
    const manager = main.manager;
    if (manager && !manager.destroyed) {
      const running = manager.getJobs({ activeOnly: true });
      manager.stopAll();
      await Promise.all(running.map((job) => job.completion));
    }
    subscriptions.dispose();
    await lumine.packages.deactivatePackage("tasks");
    for (const editor of lumine.workspace.getTextEditors())
      if (editor.getPath()?.startsWith(directory + path.sep)) editor.destroy();
    lumine.project.setPaths(previousPaths);
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error("Unsafe catalog fixture cleanup.");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function configure(configDirectory, targets) {
    fs.mkdirSync(path.join(configDirectory, ".lumine"), { recursive: true });
    const filePath = path.join(configDirectory, ".lumine/tasks.json");
    fs.writeFileSync(filePath, JSON.stringify({ tasks: targets }));
    return filePath;
  }

  function command(name, output, extra = {}) {
    return {
      name,
      cmd: "node",
      args: ["-e", `process.stdout.write(${JSON.stringify(output)})`],
      ...extra,
    };
  }

  function canonical(filePath) {
    const resolved = path.resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  it("resolves document targets only once when switching text tabs", async (t) => {
    const first = lumine.workspace.getActiveTextEditor();
    const second = await lumine.workspace.open(path.join(roots[1], "current.txt"));
    await main.refreshTask;
    const resolve = t.mock.method(main, "resolveDocumentTargets");
    lumine.workspace.paneForItem(first).activateItem(first);
    await main.refreshTask;
    assert.equal(resolve.mock.callCount(), 1);
    assert.equal(main.context().editor, first);
    lumine.workspace.paneForItem(second).activateItem(second);
    await main.refreshTask;
    assert.equal(resolve.mock.callCount(), 2);
    assert.equal(main.context().editor, second);
  });

  it("merges additional configuration files when the setting changes without replacing defaults", async () => {
    configure(roots[0], [command("Check", "default")]);
    const extra = path.join(roots[0], "tasks.json");
    fs.writeFileSync(extra, JSON.stringify({ tasks: [command("Check", "additional")] }));
    await main.refreshTargets();
    assert.equal(main.targets.length, 1);
    const originalId = main.targets[0].id;
    lumine.config.set("tasks.additionalConfigFiles", ["tasks.json"]);
    await conditionPromise(() => main.targets.length === 2, "additional task files to be merged");
    assert.equal(new Set(main.targets.map((target) => target.id)).size, 2);
    assert.equal(
      main.targets.some((target) => target.id === originalId),
      true,
    );
    assert.equal(
      main.targets.some((target) => target.configPath === extra),
      true,
    );
    assert.deepEqual(main.manager.getJobs(), []);
    lumine.config.set("tasks.additionalConfigFiles", []);
    await conditionPromise(() => main.targets.length === 1, "default task files to remain");
    assert.equal(main.targets[0].id, originalId);
  });

  async function focusSource(root, name = "current.txt") {
    const filePath = path.join(root, name);
    if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, "Another source.\n");
    const editor = await lumine.workspace.open(filePath);
    await main.refreshTargets();
    return editor;
  }

  function registerDocumentProvider(options = {}) {
    const lease = main.manager.registerProvider({
      id: "document",
      name: "Document compiler",
      supports: (filePath) => filePath.endsWith(".txt"),
      prepare: ({ filePath }) => ({
        cmd: "node",
        args: ["-e", "process.stdout.write(process.argv[1])", path.basename(filePath)],
      }),
      ...options,
    });
    subscriptions.add(lease);
    return lease;
  }

  it("uses asynchronous resolution for the picker and keeps the public resolver synchronous", async (t) => {
    const root = path.join(roots[1], "current.txt");
    const file = path.join(roots[0], "current.txt");
    const resolve = t.mock.fn(() => root);
    const resolveAsync = t.mock.fn(async () => root);
    registerDocumentProvider({ resolve, resolveAsync });
    await main.selectTask();
    const [target] = main.selectListHost.getModel().getItems();
    assert.equal(target.canonicalPath, root);
    assert.equal(target.filePath, file);
    assert.equal(target.id, main.manager.key("document", root));
    assert.equal(resolve.mock.callCount(), 0);
    const [source, signal] = resolveAsync.mock.calls.at(-1).arguments;
    assert.equal(source, file);
    assert.equal(signal.aborted, false);
    assert.equal(main.manager.resolve("document", file), root);
    assert.equal(resolve.mock.callCount(), 1);
    t.mock.method(main, "context", () => ({
      filePath: root,
      buildTarget: { providerId: "document", filePath: root },
    }));
    resolveAsync.mock.resetCalls();
    await main.refreshTargets({ reloadConfig: false });
    assert.equal(main.targets[0].resolved, true);
    assert.equal(resolveAsync.mock.callCount(), 0);
    assert.equal(resolve.mock.callCount(), 1);
  });

  it("keeps the previous picker rows inert and stops waiting for obsolete document resolutions", async (t) => {
    const deferred = Promise.withResolvers();
    const started = Promise.withResolvers();
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const run = t.mock.method(main.manager, "run", () => null);
    const buffer = lumine.workspace.getActiveTextEditor().getBuffer();
    registerDocumentProvider({
      resolveAsync: async (source, signal) => {
        if (source.endsWith("slow.txt")) {
          started.resolve(signal);
          return deferred.promise;
        }
        return source;
      },
    });
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    const old = picker.getSelectedItem();
    const publish = t.mock.method(picker, "setItems");
    buffer.setPath(path.join(roots[0], "slow.txt"));
    const pending = main.refreshTask;
    const signal = await started.promise;
    assert.equal(picker.getSelectedItem(), old);
    assert.equal(
      picker.getAvailableActions().find((a) => a.command === "tasks:choose-task").enabled,
      false,
    );
    assert.equal(await main.runTarget(old), null);
    assert.equal(run.mock.callCount(), 0);
    const filePath = path.join(roots[1], "renamed.txt");
    buffer.setPath(filePath);
    await Promise.all([pending, main.refreshTask]);
    assert.equal(signal.aborted, true);
    deferred.reject(new Error("obsolete"));
    await new Promise(setImmediate);
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), 1);
    assert.equal(picker.getSelectedItem().filePath, filePath);
  });

  it("does not pass a retired provider's task to its replacement under the same ID", async (t) => {
    const run = t.mock.method(main.manager, "run", () => null);
    const deferred = Promise.withResolvers();
    const started = Promise.withResolvers();
    let hold = false;
    const lease = registerDocumentProvider({
      resolveAsync: async (source, signal) => {
        if (!hold) return source;
        started.resolve(signal);
        return deferred.promise;
      },
    });
    await main.refreshTask;
    const [old] = main.targets;
    hold = true;
    const pending = main.refreshTargets({ reloadConfig: false });
    const signal = await started.promise;
    lease.dispose();
    registerDocumentProvider({ resolveAsync: async (source) => source });
    await Promise.all([pending, main.refreshTask]);
    assert.equal(signal.aborted, true);
    deferred.resolve(path.join(roots[1], "wrong.txt"));
    await new Promise(setImmediate);
    assert.equal(main.targets[0].id, old.id);
    assert.notEqual(main.targets[0], old);
    assert.equal(await main.runTarget(old), null);
    assert.equal(run.mock.callCount(), 0);
    await main.runTarget(main.targets[0]);
    assert.equal(run.mock.callCount(), 1);
  });

  it("keeps other providers available on a missing or failed asynchronous resolution", async (t) => {
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const resolve = t.mock.fn();
    registerDocumentProvider({ id: "unavailable", resolve, resolveAsync: async () => null });
    registerDocumentProvider({
      id: "broken",
      resolve,
      resolveAsync: async () => {
        throw new Error("offline");
      },
    });
    registerDocumentProvider();
    await main.refreshTask;
    assert.equal(resolve.mock.callCount(), 0);
    assert.equal(notify.mock.callCount(), 1);
    assert.deepEqual(
      main.targets.map((target) => target.providerId),
      ["document"],
    );
  });

  it("disables rerun during resolution and restores it without republishing unchanged rows", async (t) => {
    const deferred = Promise.withResolvers();
    let hold = false;
    registerDocumentProvider({
      resolveAsync: async (source) => {
        if (hold) await deferred.promise;
        return source;
      },
      prepare: () => null,
    });
    await main.refreshTask;
    const [target] = main.targets;
    const job = main.manager.run({ providerId: target.providerId, filePath: target.filePath });
    await job.completion;
    const panel = main.ensurePanel();
    panel.selectJob(job);
    assert.equal(panel.rerunButton.disabled, false);
    const publish = t.mock.method(main.manager, "setTargets");
    hold = true;
    const pending = main.refreshTargets({ reloadConfig: false });
    assert.equal(panel.rerunButton.disabled, true);
    deferred.resolve();
    await pending;
    assert.equal(panel.rerunButton.disabled, false);
    assert.equal(publish.mock.callCount(), 0);
  });

  it("does not await an unresponsive provider on teardown", async () => {
    const entered = Promise.withResolvers();
    const deferred = Promise.withResolvers();
    registerDocumentProvider({
      resolveAsync: (_source, signal) => {
        entered.resolve(signal);
        return deferred.promise;
      },
    });
    const signal = await entered.promise;
    const pending = main.refreshTask;
    await lumine.packages.deactivatePackage("tasks");
    assert.equal(signal.aborted, true);
    assert.deepEqual(await pending, []);
    deferred.resolve("late");
    await new Promise(setImmediate);
    assert.deepEqual(main.targets, []);
  });

  for (const binding of ["verified view", "shared artifact index"]) {
    it(`uses the ${binding} for an artifact alias with its source editor closed`, async (t) => {
      const source = path.join(roots[1], "manual.txt");
      const other = path.join(roots[1], "unrelated.txt");
      fs.writeFileSync(source, "This is the actual source.\n");
      fs.writeFileSync(other, "An unrelated candidate.\n");
      const pdf = path.join(roots[1], "rendered.pdf");
      const alias = path.join(directory, "output alias");
      fs.writeFileSync(pdf, "%PDF-owned fixture\n");
      fs.symlinkSync(roots[1], alias, process.platform === "win32" ? "junction" : "dir");
      const artifactPath = path.join(alias, "rendered.pdf");
      const verified = { providerId: "document", filePath: source };
      t.mock.method(lumine.workspace, "getActiveTextEditor", () => null);
      t.mock.method(
        lumine.workspace.getCenter(),
        "getActivePaneItem",
        globalThis.mockResult.value({
          getPath: () => artifactPath,
          getResolvedBuildTarget: () => (binding === "verified view" ? verified : null),
        }),
      );
      registerDocumentProvider({ resolve: () => other });
      if (binding === "shared artifact index") main.manager.associateArtifact(verified, pdf);
      configure(roots[1], [
        command("Print active file", "", {
          args: [
            "-e",
            "process.stdout.write(JSON.stringify(process.argv.slice(1)))",
            "{FILE_ACTIVE}",
            "{FILE_ACTIVE_PATH}",
            "{FILE_ACTIVE_NAME}",
            "{SELECTION}",
            "{ROW}",
            "{COLUMN}",
          ],
        }),
      ]);
      await main.refreshTargets();
      const documentTarget = main.targets.find((target) => target.providerId === "document");
      assert.equal(documentTarget?.filePath, source);
      assert.equal(documentTarget?.canonicalPath, source);
      const documentJob = await main.runTarget(documentTarget);
      await documentJob.completion;
      assert.equal(documentJob.stdout, "manual.txt");

      const configured = main.targets.find((target) => target.name === "Print active file");
      const configuredJob = await main.runTarget(configured);
      await configuredJob.completion;
      assert.deepEqual(JSON.parse(configuredJob.stdout), [
        source,
        roots[1],
        "manual.txt",
        "",
        "",
        "",
      ]);
    });
  }

  it("discovers every project and nested config with its own working directory", async () => {
    const nested = path.join(roots[0], "packages", "engine");
    const task = {
      name: "Check",
      cmd: "node",
      args: ["-e", "process.stdout.write(process.cwd())"],
    };
    for (const configRoot of [roots[0], nested, roots[1]]) configure(configRoot, [task]);
    await main.refreshTargets();
    const targets = main.manager.getTargets();
    assert.equal(targets.length, 3);
    assert.equal(new Set(targets.map((target) => target.id)).size, 3);
    assert.deepEqual(
      targets.map((target) => canonical(target.cwd)).sort(),
      [roots[0], nested, roots[1]].map(canonical).sort(),
    );
    assert.equal(main.manager.getJobs().length, 0);
    for (const target of targets) {
      assert.equal(target.id, main.manager.key(target.providerId, target.filePath));
      assert.equal(
        canonical(target.projectPath),
        canonical(target.cwd).startsWith(canonical(roots[1]))
          ? canonical(roots[1])
          : canonical(roots[0]),
      );
      const job = await main.runTarget(target);
      await job.completion;
      assert.equal(canonical(job.stdout), canonical(target.cwd));
    }
  });

  it("keeps a config target's identity stable across order and command argument changes", async () => {
    const first = command("First", "first");
    configure(roots[0], [first, command("Selected", "old")]);
    await main.refreshTargets();
    const selected = main.manager.getTargets().find((target) => target.name === "Selected");
    configure(roots[0], [command("Selected", "new"), first]);
    await main.refreshTargets();
    assert.equal(
      main.manager.getTargets().find((target) => target.name === "Selected").id,
      selected.id,
    );
    const job = await main.runTarget(selected);
    await job.completion;
    assert.equal(job.stdout, "new");
    assert.equal(job.targetId, selected.id);
  });

  it("keeps the first expanded command when a job listener submits a duplicate", async () => {
    configure(roots[0], [
      {
        name: "Selection",
        cmd: "node",
        args: ["-e", "process.stdout.write(process.argv[1])", "{SELECTION}"],
      },
    ]);
    const editor = await focusSource(roots[0]);
    editor.setSelectedBufferRange([
      [0, 0],
      [0, 7],
    ]);
    const target = main.manager.getTargets().find((candidate) => candidate.name === "Selection");
    let duplicate;
    subscriptions.add(
      main.manager.onDidChangeJob((job) => {
        if (job.targetId !== target.id || job.state !== "preparing" || duplicate) return;
        editor.setSelectedBufferRange([
          [0, 8],
          [0, 14],
        ]);
        duplicate = main.runTarget(target, { editor });
      }),
    );
    const first = await main.runTarget(target, { editor });
    assert.equal(await duplicate, first);
    await first.completion;
    assert.equal(first.stdout, "Current");
  });

  it("forwards each task's observation mode through its retained project provider", async () => {
    configure(roots[0], [
      command("Default", "default"),
      command("Observe", "old", { observationMode: "content" }),
    ]);
    await main.refreshTargets();
    const selected = main.targets.find((target) => target.name === "Observe");
    const fallback = main.targets.find((target) => target.name === "Default");
    main.ensureProjectProvider(selected);
    main.ensureProjectProvider(fallback);
    const provider = main.manager.providers.get(selected.providerId).provider;
    assert.equal(provider.observationMode, "content");
    assert.equal(main.manager.providers.get(fallback.providerId).provider.observationMode, "write");

    configure(roots[0], [command("Observe", "new", { observationMode: "write" })]);
    await main.refreshTargets();
    main.ensureProjectProvider(main.targets[0]);
    assert.equal(main.manager.providers.get(selected.providerId).provider, provider);
    assert.equal(provider.observationMode, "write");
    assert.deepEqual(main.manager.getJobs(), []);
  });

  it("distinguishes duplicate names and preserves their IDs after unrelated insertions", async () => {
    const first = command("Check", "one"),
      second = command("Check", "two");
    configure(roots[0], [first, second]);
    await main.refreshTargets();
    const original = main.manager.getTargets().filter((target) => target.name === "Check");
    assert.equal(original.length, 2);
    assert.notEqual(original[0].id, original[1].id);
    configure(roots[0], [command("Unrelated", "extra"), first, second]);
    await main.refreshTargets();
    const refreshed = main.manager.getTargets().filter((target) => target.name === "Check");
    assert.deepEqual(
      refreshed.map((target) => target.id),
      original.map((target) => target.id),
    );
    const job = await main.runTarget(refreshed[1]);
    await job.completion;
    assert.equal(job.stdout, "two");
  });

  it("preserves configured definitions while source context and providers change", async () => {
    configure(roots[0], [command("Configured", "configured")]);
    await main.refreshTargets();
    const configured = main.manager.getTargets()[0];
    registerDocumentProvider();
    await focusSource(roots[1]);
    assert.equal(
      main.manager.getTargets().some((target) => target.providerId === "document"),
      true,
    );
    assert.equal(
      main.manager.getTargets().some((target) => target.id === configured.id),
      true,
    );
    subscriptions.add(
      main.manager.registerProvider({
        id: "unrelated",
        name: "Other compiler",
        supports: () => false,
        prepare: () => ({ cmd: "node", args: ["--version"] }),
      }),
    );
    await main.refreshTargets();
    assert.equal(
      main.manager.getTargets().some((target) => target.id === configured.id),
      true,
    );
    assert.equal(main.manager.getJobs().length, 0);
    const job = await main.runTarget(configured);
    await job.completion;
    assert.equal(job.stdout, "configured");
  });

  it("updates document choices while retaining the previous source's execution history", async () => {
    registerDocumentProvider();
    await main.refreshTargets();
    const first = main.manager.getTargets().find((target) => target.providerId === "document");
    const job = await main.runTarget(first);
    await job.completion;
    const next = await focusSource(roots[1], "next.txt");
    const current = main.manager.getTargets().find((target) => target.providerId === "document");
    assert.equal(current.filePath, next.getPath());
    assert.notEqual(current.id, first.id);
    assert.equal(
      main.manager.getTargets().some((target) => target.id === first.id),
      false,
    );
    assert.equal(
      main.manager.getJobs().find((entry) => entry.targetId === first.id),
      job,
    );
    const choices = main.manager.getTargets().map((target) => target.id);
    main.ensurePanel().selectJob(job);
    assert.deepEqual(
      main.manager.getTargets().map((target) => target.id),
      choices,
    );
    assert.equal(main.manager.getJobs().length, 1);
    assert.equal(await main.runTarget(first), null);
  });

  it("uses the provider's canonical root for included-source target identity", async () => {
    const root = path.join(roots[0], "current.txt");
    registerDocumentProvider({ resolve: () => root });
    await main.refreshTargets();
    const original = main.manager.getTargets().find((target) => target.providerId === "document");
    const job = await main.runTarget(original);
    await job.completion;
    await focusSource(roots[0], "included.txt");
    const current = main.manager.getTargets().find((target) => target.providerId === "document");
    assert.equal(current.canonicalPath, root);
    assert.equal(current.id, original.id);
    assert.deepEqual(main.manager.getJobs({ providerId: "document" }), [job]);
  });

  it("keeps the center document's target available while the Tasks panel has focus", async (t) => {
    registerDocumentProvider();
    await main.refreshTargets();
    const target = main.manager
      .getTargets()
      .find((candidate) => candidate.providerId === "document");
    const crawl = t.mock.method(lumine.project, "crawl");
    const panel = main.ensurePanel();
    await panel.show();
    panel.focus();
    assert.equal(panel.element.contains(document.activeElement), true);
    await main.refreshTargets({ reloadConfig: false });
    assert.equal(
      main.manager.getTargets().some((candidate) => candidate.id === target.id),
      true,
    );
    assert.equal(crawl.mock.callCount(), 0);
    const job = await main.runTarget(target);
    await job.completion;
    assert.equal(job.filePath, path.join(roots[0], "current.txt"));
    assert.equal(job.stdout, "current.txt");
  });

  it("opens the task picker without execution and runs only the explicitly chosen task", async (t) => {
    configure(roots[0], [command("First", "one"), command("Second", "two")]);
    await main.refreshTargets();
    const run = t.mock.method(main, "runTarget");
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    assert.equal(main.selectListHost.isVisible(), true);
    assert.equal(picker.getItems().length, 2);
    assert.equal(main.manager.getJobs().length, 0);
    assert.equal(run.mock.callCount(), 0);
    const index = picker.getItems().findIndex((target) => target.name === "Second");
    const chosen = picker.getItems()[index];
    await picker.selectIndex(index);
    await picker.runAction("tasks:choose-task");
    assert.equal(run.mock.callCount(), 1);
    const requested = run.mock.calls.at(-1).arguments[0];
    assert.equal(typeof requested === "string" ? requested : requested.id, chosen.id);
    const job = main.manager.getJobs()[0];
    await job.completion;
    assert.equal(job.stdout, "two");
    assert.equal(main.selectListHost.isVisible(), false);
    await main.selectTask();
    assert.equal(main.manager.getJobs().length, 1);
    assert.equal(run.mock.callCount(), 1);
  });

  it("reads fresh task definitions whenever the picker is opened again", async () => {
    configure(roots[0], [command("Original", "old")]);
    await main.selectTask();
    const host = main.selectListHost;
    const picker = host.getModel();
    assert.deepEqual(
      picker.getItems().map((item) => item.name),
      ["Original"],
    );
    await host.hide();
    configure(roots[0], [command("Updated", "new")]);
    await main.selectTask();
    assert.equal(main.selectListHost, host);
    assert.deepEqual(
      picker.getItems().map((item) => item.name),
      ["Updated"],
    );
    assert.deepEqual(main.manager.getJobs(), []);
  });

  it("offers a local refresh action even when the task list is empty", async () => {
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    assert.deepEqual(picker.getItems(), []);
    const refresh = picker
      .getAvailableActions()
      .find((action) => action.command === "tasks:refresh-tasks");
    assert.equal(refresh.context, "dialog");
    assert.deepEqual(refresh.keystrokes, ["f5"]);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "tasks:refresh-tasks"),
      false,
    );
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "tasks:refresh-targets"),
      false,
    );
    configure(roots[0], [command("Discovered", "new")]);
    await picker.runAction("tasks:refresh-tasks");
    assert.deepEqual(
      picker.getItems().map((item) => item.name),
      ["Discovered"],
    );
    assert.equal(main.selectListHost.isVisible(), true);
    assert.deepEqual(main.manager.getJobs(), []);
  });

  it("reloads with F5 inside the picker while preserving the query and execution history", async (t) => {
    configure(roots[0], [command("Tasks One", "one")]);
    await main.refreshTargets();
    const job = await main.runTarget(main.targets[0]);
    await job.completion;
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    await picker.setQuery("Tasks");
    const input = picker.getQueryEditor().getElement();
    const reload = t.mock.method(picker, "reload");
    configure(roots[0], [command("Tasks One", "one"), command("Tasks Two", "two")]);
    lumine.keymaps.handleKeyboardEvent(
      lumine.keymaps.constructor.buildKeydownEvent("f5", { target: input }),
    );
    await conditionPromise(
      () => reload.mock.callCount() === 1,
      "the task picker refresh key binding",
    );
    await reload.mock.calls.at(-1).result;
    assert.equal(picker.getQuery(), "Tasks");
    assert.deepEqual(
      picker.getItems().map((item) => item.name),
      ["Tasks One", "Tasks Two"],
    );
    assert.equal(main.selectListHost.isVisible(), true);
    assert.deepEqual(main.manager.getJobs(), [job]);
    assert.ok(job.log.getText().includes("one"));
    assert.deepEqual(
      lumine.keymaps.findKeyBindings({
        target: lumine.workspace.getElement(),
        command: "tasks:refresh-tasks",
      }),
      [],
    );
  });

  it("retires removed config commands while preserving completed tasks and logs", async () => {
    const configPath = configure(roots[0], [
      command("Retained", "retained", { commandName: "tasks:catalog-task" }),
    ]);
    await main.refreshTargets();
    const target = main.manager.getTargets()[0];
    const job = await main.runTarget(target);
    await job.completion;
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "tasks:catalog-task"),
      true,
    );
    fs.unlinkSync(configPath);
    await main.refreshTargets();
    assert.equal(
      main.manager.getTargets().some((candidate) => candidate.id === target.id),
      false,
    );
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "tasks:catalog-task"),
      false,
    );
    const historical = main.manager.getJobs().find((entry) => entry.targetId === target.id);
    assert.equal(historical, job);
    assert.equal(historical.state, "passed");
    assert.ok(job.log.getText().includes("retained"));
    const count = main.manager.getJobs().length;
    assert.equal(await main.runTarget(target), null);
    assert.equal(main.manager.getJobs().length, count);
  });

  it("lets a running removed config task finish under its original provider", async () => {
    const configPath = configure(roots[0], [
      {
        name: "Held",
        cmd: "node",
        args: ["-e", "console.log('started');setTimeout(()=>{},5000)"],
      },
    ]);
    await main.refreshTargets();
    const target = main.manager.getTargets()[0];
    const job = await main.runTarget(target);
    await conditionPromise(
      () => job.stdout.includes("started"),
      "configured process started",
      10000,
    );
    fs.unlinkSync(configPath);
    await main.refreshTargets();
    assert.equal(main.isActive(job), true);
    assert.equal(
      main.manager.getTargets().some((candidate) => candidate.id === target.id),
      false,
    );
    assert.equal(main.manager.providers.has(target.providerId), true);
    job.stop();
    await job.completion;
    await conditionPromise(
      () => !main.manager.providers.has(target.providerId),
      "removed provider retired",
      10000,
    );
    assert.equal(
      main.manager.getJobs().find((entry) => entry.targetId === target.id),
      job,
    );
    assert.equal(job.state, "cancelled");
  });

  it("keeps a running plan snapshot while the same target definition changes", async () => {
    configure(roots[0], [
      {
        name: "Snapshot",
        cmd: "node",
        args: ["-e", "console.log('started');setTimeout(()=>process.stdout.write('old'),150)"],
      },
    ]);
    await main.refreshTargets();
    const target = main.manager.getTargets()[0];
    const first = await main.runTarget(target);
    await conditionPromise(
      () => first.stdout.includes("started"),
      "snapshot process started",
      10000,
    );
    configure(roots[0], [command("Snapshot", "new")]);
    await main.refreshTargets();
    assert.equal(main.manager.getTargets()[0].id, target.id);
    await first.completion;
    assert.equal(first.stdout, "started\nold");
    const second = await main.runTarget(target);
    await second.completion;
    assert.equal(second.stdout, "new");
    assert.equal(second.targetId, first.targetId);
    const history = main.manager.getLogs().filter((job) => job.targetId === target.id);
    assert.deepEqual(history, [second, first]);
  });
});
