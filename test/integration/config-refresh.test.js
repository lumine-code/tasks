const { beforeEach, afterEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("Tasks configuration refresh", () => {
  let main, roots, files, changed, crawl;

  function write(root, name, extra = {}, relative = ".lumine/tasks.json") {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([{ name, cmd: "node", ...extra }]));
    files.add(file);
    return file;
  }

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    if (lumine.packages.isPackageActive("tasks")) await lumine.packages.deactivatePackage("tasks");
    const directory = fs.mkdtempSync(path.join(lumine.getConfigDirPath(), "tasks-refresh-"));
    roots = Array.from({ length: 12 }, (_, index) => path.join(directory, String(index)));
    files = new Set();
    roots.forEach((root, index) =>
      write(root, "Task " + index, { commandName: "tasks:custom-" + index }),
    );
    t.mock.method(lumine.project, "getPaths", () => roots);
    t.mock.method(lumine.project, "onDidChangeFiles", (callback) => {
      changed = callback;
      return new Disposable();
    });
    crawl = t.mock.method(
      lumine.project,
      "crawl",
      async ({ directoryPaths: [root], didFindPaths }) => {
        didFindPaths([...files].filter((file) => file.startsWith(root + path.sep)));
      },
    );
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    await main.refreshTask;
    assert.equal(main.targets.length, roots.length);
    crawl.mock.resetCalls();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("tasks");
  });

  const crawled = () =>
    crawl.mock.calls.map(({ arguments: [options] }) => options.directoryPaths[0]).sort();

  it("creates the configuration catalogue on the first folder and releases it on the last", async () => {
    const root = roots[0];
    roots.length = 0;
    await lumine.packages.deactivatePackage("tasks");
    main = (await lumine.packages.activatePackage("tasks")).mainModule;
    await main.refreshTask;
    assert.equal(main.catalog, null);
    assert.equal(main.provideTasks(), main.manager);
    changed([{ path: path.join(root, ".lumine/tasks.json") }]);
    assert.deepEqual(crawled(), []);
    roots.push(root);
    await main.refreshTargets();
    assert.deepEqual(crawled(), [root]);
    assert.equal(main.targets[0].name, "Task 0");
    roots.length = 0;
    await main.refreshTargets();
    assert.equal(main.catalog, null);
    assert.deepEqual(main.targets, []);
  });

  it("uses the current project snapshot for the active file and releases the index on close", async () => {
    const nested = path.join(roots[0], "nested");
    const file = path.join(nested, "document.txt");
    assert.equal(main.projectPathForFile(file), roots[0]);
    const index = main.projectPathIndex;
    assert.equal(main.projectPathForFile(roots[1]), roots[1]);
    assert.equal(main.projectPathIndex, index);
    roots[1] = nested;
    assert.equal(main.projectPathForFile(file), nested);
    assert.equal(main.projectPathForFile(path.dirname(roots[0])), null);
    assert.equal(main.projectPathForFile(null), null);
    await lumine.packages.deactivatePackage("tasks");
    assert.equal(main.projectPathIndex, null);
  });

  it("coalesces overlapping events, rescans all owning roots and preserves the visible selection", async (t) => {
    const nested = path.join(roots[0], "nested");
    roots.push(nested);
    const file = write(nested, "Nested", {}, "additional.json");
    lumine.config.set("tasks.additionalConfigFiles", ["additional.json"]);
    await main.selectTask();
    const picker = main.selectListHost.getModel();
    const selected = main.targets.find((target) => target.name === "Task 8");
    assert.equal(main.targets.find((target) => target.name === "Nested").projectPath, nested);
    await picker.selectItemById(selected.id);
    const render = t.mock.method(picker, "setItems");
    const registration = main.targetCommands.get("tasks:custom-8");
    crawl.mock.resetCalls();
    write(nested, "Updated", {}, "additional.json");
    const second = write(roots[1], "Replacement");
    changed([{ path: file }, { path: file }, { path: path.join(roots[2], "unrelated.json") }]);
    changed([{ path: second }]);
    assert.equal(picker.getSelectedItem().id, selected.id);
    await main.refreshTask;
    assert.deepEqual(crawled(), [roots[0], roots[1], nested].sort());
    assert.equal(main.targets.filter((target) => target.name === "Updated").length, 1);
    assert.equal(main.targets.find((target) => target.name === "Updated").projectPath, nested);
    assert.equal(render.mock.callCount(), 1);
    assert.equal(render.mock.calls[0].arguments[1].preserveViewport, true);
    assert.equal(picker.getSelectedItem().id, selected.id);
    assert.equal(main.targetCommands.get("tasks:custom-8"), registration);
    await main.refreshTargets({ reloadConfig: false });
    assert.equal(render.mock.callCount(), 1);
    assert.equal(crawl.mock.callCount(), 3);
  });

  it("does not execute a withdrawn command during the debounce window", async (t) => {
    const run = t.mock.method(main.manager, "run", () => null);
    const target = main.targets[0];
    const changedFile = write(roots[0], target.name, { args: ["new"] });
    changed([{ path: changedFile }]);
    await lumine.commands.dispatch(lumine.workspace.getElement(), "tasks:custom-0");
    assert.equal(run.mock.callCount(), 0);
    assert.equal(
      lumine.commands.canDispatch(lumine.workspace.getElement(), "tasks:custom-0"),
      false,
    );
    await main.runTarget(target);
    assert.deepEqual(run.mock.calls[0].arguments[1].args, ["new"]);
    fs.unlinkSync(changedFile);
    changed([{ path: changedFile }]);
    assert.equal(await main.runTarget(target), null);
    assert.equal(run.mock.callCount(), 1);
    assert.deepEqual(crawled(), [roots[0], roots[0]]);
  });

  it("supersedes a changed crawl without cancelling another root or publishing a stale completion", async (t) => {
    const older = Promise.withResolvers();
    const other = Promise.withResolvers();
    for (const pending of [older, other]) pending.promise.cancel = t.mock.fn();
    const [first, second] = roots;
    const file = write(first, "Fresh");
    let replaced = false;
    crawl.mock.mockImplementation(({ directoryPaths: [root], didFindPaths }) => {
      didFindPaths([path.join(root, ".lumine/tasks.json")]);
      if (root === second) return other.promise;
      if (root === first && !replaced) return older.promise;
      return Promise.resolve();
    });
    const publish = t.mock.method(main.manager, "setTargets");
    const previous = main.refreshTargets();
    await globalThis.conditionPromise(
      () => crawled().includes(first) && crawled().includes(second),
    );
    replaced = true;
    changed([{ path: file }]);
    const next = main.refreshTargets({ reloadConfig: false });
    assert.equal(older.promise.cancel.mock.callCount(), 1);
    assert.equal(other.promise.cancel.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), 0);
    other.resolve();
    await Promise.all([previous, next]);
    older.reject(new Error("late failure"));
    await new Promise(setImmediate);
    assert.deepEqual(crawled(), [...roots, first].sort());
    assert.equal(main.targets[0].name, "Fresh");
    assert.equal(publish.mock.callCount(), 1);
  });

  it("bounds active crawls and abandons queued roots when the package closes", async (t) => {
    const pending = Promise.withResolvers();
    pending.promise.cancel = t.mock.fn();
    crawl.mock.mockImplementation(() => pending.promise);
    const loading = main.refreshTargets();
    await globalThis.conditionPromise(() => crawl.mock.callCount() === 8);
    await new Promise(setImmediate);
    assert.equal(crawl.mock.callCount(), 8);
    await lumine.packages.deactivatePackage("tasks");
    assert.deepEqual(await loading, []);
    pending.resolve();
    await new Promise(setImmediate);
    assert.equal(crawl.mock.callCount(), 8);
    assert.equal(pending.promise.cancel.mock.callCount(), 8);
  });
});
