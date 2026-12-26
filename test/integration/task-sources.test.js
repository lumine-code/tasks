const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("Task source snapshots", () => {
  let directory, source, child, snapshots, handles, invalidated, errors, readiness;
  const contents = "original\n";
  const deferred = () => {
    let resolve;
    const promise = new Promise((value) => {
      resolve = value;
    });
    return { promise, resolve };
  };

  beforeEach((t) => {
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "task-sources-")));
    source = path.join(directory, "source.txt");
    child = path.join(directory, "child.txt");
    fs.writeFileSync(source, contents);
    handles = [];
    readiness = Promise.resolve();
    invalidated = t.mock.fn();
    errors = t.mock.fn();
    t.mock.method(lumine.fileWatchClient, "watchFile", (filePath) => {
      const listeners = {};
      const handle = {
        filePath,
        ready: readiness,
        onDidChange: (callback) => {
          listeners.change = callback;
          return new Disposable();
        },
        onDidInvalidate: (callback) => {
          listeners.invalidate = callback;
          return new Disposable();
        },
        onDidError: (callback) => {
          listeners.error = callback;
          return new Disposable();
        },
        dispose: t.mock.fn(),
        change: (action = "updated") => listeners.change([{ action, path: filePath }]),
        recover: () => listeners.invalidate({ path: filePath, generation: 2 }),
        fail: (error) => listeners.error(error),
      };
      handles.push(handle);
      return handle;
    });
    snapshots = new (require("../../lib/task-sources"))(invalidated, errors);
  });

  afterEach(async () => {
    snapshots.dispose();
    const resolved = fs.realpathSync.native(directory);
    if (
      path.dirname(resolved) !== fs.realpathSync.native(os.tmpdir()) ||
      !path.basename(resolved).startsWith("task-sources-")
    )
      throw new Error("Unsafe fixture cleanup.");
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("withdraws a deleted and recreated source even when delivery is one update", async () => {
    await snapshots.add([source]);
    fs.unlinkSync(source);
    fs.writeFileSync(source, "new document\n");
    handles[0].change();
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 1);
    assert.equal(handles[0].dispose.mock.callCount(), 1);
    fs.writeFileSync(source, contents);
    handles[0].change();
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 1);
  });

  it("keeps an identical atomic replacement and ignores timestamp changes", async () => {
    await snapshots.add([source]);
    const replacement = path.join(directory, "replacement");
    fs.writeFileSync(replacement, contents);
    fs.renameSync(replacement, source);
    handles[0].change();
    assert.equal(await snapshots.verify(), true);
    assert.equal(invalidated.mock.callCount(), 0);
  });

  it("detects changed bytes with preserved size and modification time", async () => {
    await snapshots.add([source]);
    const stat = fs.statSync(source);
    fs.writeFileSync(source, "modified\n");
    fs.utimesSync(source, stat.atime, stat.mtime);
    handles[0].change();
    assert.equal(await snapshots.verify(), false);
  });

  it("tracks dependencies and missing diagnostic targets, deduplicating paths", async () => {
    await snapshots.add([source, child, path.join(directory, ".", "source.txt")]);
    assert.equal(handles.length, 2);
    assert.equal(await snapshots.verify(), true);
    fs.writeFileSync(child, "created\n");
    handles[1].change("created");
    assert.equal(await snapshots.verify(), false);
    assert.equal(
      handles.every((handle) => handle.dispose.mock.callCount() === 1),
      true,
    );
  });

  it("does not miss a source replacement while observation is arming", async (t) => {
    const armed = deferred();
    readiness = armed.promise;
    const read = snapshots.read.bind(snapshots);
    let initialRead;
    t.mock.method(snapshots, "read", (filePath) => {
      const pending = read(filePath);
      initialRead ||= pending;
      return pending;
    });
    const added = snapshots.add([source]);
    // The coherent baseline finishes before the watcher becomes ready.
    await initialRead;
    fs.writeFileSync(source, "replacement\n");
    armed.resolve();
    await added;
    assert.equal(await snapshots.verify(), false);
  });

  it("withdraws reports across watcher recovery even when bytes stayed equal", async () => {
    await snapshots.add([source]);
    handles[0].recover();
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 1);
  });

  it("does not revive or notify after disposal or late watcher callbacks", async () => {
    await snapshots.add([source]);
    snapshots.dispose();
    handles[0].change("deleted");
    handles[0].recover();
    handles[0].fail(new Error("late error"));
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(handles[0].dispose.mock.callCount(), 1);
  });

  it("settles active and queued source reads when their owner retires", async (t) => {
    const inputs = Array.from({ length: 12 }, (_, index) => path.join(directory, `${index}.pdf`));
    for (const input of inputs) fs.writeFileSync(input, "compiler input\n");
    const opens = t.mock.method(fs.promises, "open");
    const adding = snapshots.add(inputs);
    assert.ok(opens.mock.callCount() > 0);
    assert.ok(opens.mock.callCount() < inputs.length);
    snapshots.dispose();
    await adding;
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(
      handles.every((handle) => handle.dispose.mock.callCount() === 1),
      true,
    );
  });

  it("withdraws and reports a failed watcher without an unhandled ready rejection", async () => {
    const failure = new Error("observation failed");
    readiness = Promise.reject(failure);
    await snapshots.add([source]);
    assert.equal(await snapshots.verify(), false);
    assert.equal(invalidated.mock.callCount(), 1);
    assert.deepEqual(
      errors.mock.calls.map((call) => call.arguments),
      [[failure]],
    );
  });
});
