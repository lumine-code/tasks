const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const { Emitter } = require("lumine");

describe("Task artifact activity", () => {
  let index, writer, pdf, events, watcher, changes, refreshStarted, writerStateChanged;

  beforeEach((t) => {
    // Path resolution and SQLite do real I/O. Keep their refresh timers on the
    // same renderer clock and wait for the notifications they actually produce.

    const ArtifactIndex = require("../../lib/artifact-index");
    const profile = temp.mkdirSync({ dir: lumine.getConfigDirPath(), prefix: "artifact-index-" });
    index = new ArtifactIndex(profile);
    writer = new ArtifactIndex(profile);
    pdf = path.join(profile, "output.pdf");
    changes = [];
    refreshStarted = Promise.withResolvers();
    writerStateChanged = Promise.withResolvers();
    const refresh = index.refresh.bind(index);
    t.mock.method(index, "refresh", () => {
      const completion = refresh();
      refreshStarted.resolve({ completion });
      refreshStarted = Promise.withResolvers();
      return completion;
    });

    // Control the order of file hints independently of the actual SQLite commits.
    // The cross-manager spec in exclusive-output-spec exercises native delivery.
    events = new Emitter();
    watcher = {
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: (callback) => events.on("change", callback),
      onDidInvalidate: (callback) => events.on("invalidate", callback),
      onDidError: (callback) => events.on("error", callback),
      dispose: t.mock.fn(() => events.dispose()),
    };
    t.mock.method(
      lumine.fileWatchClient,
      "watchFile",
      (
        (value) => () =>
          value
      )(watcher),
    );
  });

  afterEach(async () => {
    await Promise.all([index.dispose(), writer.dispose()]);
  });

  function nextRefreshCompletion() {
    return refreshStarted.promise.then(({ completion }) => completion);
  }

  async function observe() {
    const observed = writerStateChanged.promise;
    const refreshed = nextRefreshCompletion();
    const subscription = index.observe(pdf, (active) => {
      changes.push(active);
      writerStateChanged.resolve();
      writerStateChanged = Promise.withResolvers();
    });
    await Promise.all([observed, refreshed]);
    return subscription;
  }

  it("shares one watch, leaves SQLite idle and releases it with the last listener", async (t) => {
    const schedule = t.mock.method(index, "schedule");
    const reads = t.mock.method(index, "rows");
    const first = await observe();
    const second = await observe();
    assert.deepEqual(changes, [false, false]);
    assert.deepEqual(
      lumine.fileWatchClient.watchFile.mock.calls.map((call) => call.arguments),
      [[index.filePath]],
    );
    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(
      schedule.mock.calls.map((call) => call.arguments).map(([delay = 0]) => delay),
      [0, 0],
    );
    first.dispose();
    assert.equal(watcher.dispose.mock.callCount(), 0);
    second.dispose();
    assert.equal(watcher.dispose.mock.callCount(), 1);
  });

  it("reports failed watch teardown even when the manager stays open", async (t) => {
    const report = t.mock.method(console, "error", () => {});
    const release = Promise.withResolvers();
    watcher.closed = release.promise;
    const subscription = await observe();
    subscription.dispose();
    const error = new Error("Unsubscribe failed");
    release.reject(error);
    await index.closed;
    assert.deepEqual(
      report.mock.calls.map((call) => call.arguments),
      [["Unable to release the task artifact watch", error]],
    );
  });

  it("checks a foreign writer for crashes and stops when only a source mapping remains", async (t) => {
    const pid = process.pid + 1;
    let writing = true;
    const reads = t.mock.method(index, "rows", async ([, artifact]) => {
      const rows = [{ pid, artifact, source: "{}" }];
      if (writing) rows.push({ pid, artifact, source: null });
      return rows;
    });
    await observe();
    assert.deepEqual(changes, [true]);
    const rechecked = nextRefreshCompletion();
    writing = false;
    await rechecked;
    assert.deepEqual(changes, [true, false]);
    assert.equal(reads.mock.callCount(), 2);
    assert.equal(index.timer, null);
  });

  it("rechecks writers while the watcher is unavailable and returns to idle on recovery", async (t) => {
    const report = t.mock.method(console, "error", () => {});
    await observe();
    const afterError = nextRefreshCompletion();
    events.emit("error", new Error("Observation was interrupted"));
    await afterError;
    assert.equal(report.mock.callCount(), 1);
    const active = writerStateChanged.promise;
    await writer.beginWriting("compile", [pdf], undefined, new AbortController().signal);
    await active;
    assert.deepEqual(changes, [false, true]);

    const inactive = writerStateChanged.promise;
    writer.endWriting("compile");
    await writer.pendingWrites;
    const recovered = nextRefreshCompletion();
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    await Promise.all([inactive, recovered]);
    assert.deepEqual(changes, [false, true, false]);
    assert.equal(index.timer, null);
  });

  it("does not publish an idle snapshot superseded by another writer during the read", async (t) => {
    const signal = new AbortController().signal;
    await writer.beginWriting("first", [pdf], undefined, signal);
    await observe();
    assert.deepEqual(changes, [true]);
    writer.endWriting("first");
    await writer.pendingWrites;
    const pending = Promise.withResolvers();
    const reads = t.mock.method(index, "rows");
    reads.mock.mockImplementationOnce(() => pending.promise);
    const reading = refreshStarted.promise;
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    const { completion } = await reading;
    assert.equal(reads.mock.callCount(), 1);

    await writer.beginWriting("next", [pdf], undefined, signal);
    const reread = nextRefreshCompletion();
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    pending.resolve([]);
    await Promise.all([completion, reread]);
    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(changes, [true]);

    writer.endWriting("next");
    await writer.pendingWrites;
    const released = nextRefreshCompletion();
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    await released;
    assert.deepEqual(changes, [true, false]);
  });

  it("publishes local profile reservations and releases without a filesystem hint", async () => {
    await observe();
    const active = writerStateChanged.promise;
    await index.beginWriting("compile", [], "profile", new AbortController().signal);
    await active;
    assert.deepEqual(changes, [false, true]);
    const inactive = writerStateChanged.promise;
    index.endWriting("compile");
    await index.pendingWrites;
    await inactive;
    assert.deepEqual(changes, [false, true, false]);
  });
});
