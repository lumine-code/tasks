const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const { Emitter } = require("lumine");

describe("Task artifact activity", () => {
  let index, writer, pdf, events, watcher, changes;

  beforeEach(() => {
    const ArtifactIndex = require("../lib/artifact-index");
    const profile = temp.mkdirSync({ dir: lumine.getConfigDirPath(), prefix: "artifact-index-" });
    index = new ArtifactIndex(profile);
    writer = new ArtifactIndex(profile);
    pdf = path.join(profile, "output.pdf");
    changes = [];

    // Control the order of file hints independently of the actual SQLite commits.
    // The cross-manager spec in exclusive-output-spec exercises native delivery.
    events = new Emitter();
    watcher = {
      ready: Promise.resolve(),
      closed: Promise.resolve(),
      onDidChange: (callback) => events.on("change", callback),
      onDidInvalidate: (callback) => events.on("invalidate", callback),
      onDidError: (callback) => events.on("error", callback),
      dispose: jasmine.createSpy("dispose database watch").and.callFake(() => events.dispose()),
    };
    spyOn(lumine.fileWatchClient, "watchFile").and.returnValue(watcher);
  });

  afterEach(async () => {
    await Promise.all([index.dispose(), writer.dispose()]);
  });

  async function observe({ fakeClock = true } = {}) {
    const count = changes.length;
    const subscription = index.observe(pdf, (active) => changes.push(active));
    await window.conditionPromise(() => {
      if (fakeClock) window.advanceClock(0);
      return changes.length > count;
    }, "the initial writer state");
    return subscription;
  }

  async function advance(milliseconds = 0) {
    window.advanceClock(milliseconds);
    await window.flushMicrotasks();
  }

  it("shares one watch, leaves SQLite idle and releases it with the last listener", async () => {
    // Let the renderer clock drive startup while path resolution and the first
    // SQLite read use real I/O. Verify that neither read schedules a poll.
    jasmine.useRealClock();
    const schedule = spyOn(index, "schedule").and.callThrough();
    const reads = spyOn(index, "rows").and.callThrough();
    const first = await observe({ fakeClock: false });
    const second = await observe({ fakeClock: false });
    expect(changes).toEqual([false, false]);
    expect(lumine.fileWatchClient.watchFile).toHaveBeenCalledOnceWith(index.filePath);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(schedule.calls.allArgs().map(([delay = 0]) => delay)).toEqual([0, 0]);
    first.dispose();
    expect(watcher.dispose).not.toHaveBeenCalled();
    second.dispose();
    expect(watcher.dispose).toHaveBeenCalledTimes(1);
  });

  it("reports failed watch teardown even when the manager stays open", async () => {
    const report = spyOn(console, "error");
    const release = Promise.withResolvers();
    watcher.closed = release.promise;
    const subscription = await observe();
    subscription.dispose();
    const error = new Error("Unsubscribe failed");
    release.reject(error);
    await window.flushMicrotasks();
    expect(report).toHaveBeenCalledOnceWith("Unable to release the task artifact watch", error);
  });

  it("checks a foreign writer for crashes and stops when only a source mapping remains", async () => {
    const pid = process.pid + 1;
    let writing = true;
    const reads = spyOn(index, "rows").and.callFake(async ([, artifact]) => {
      const rows = [{ pid, artifact, source: "{}" }];
      if (writing) rows.push({ pid, artifact, source: null });
      return rows;
    });
    await observe();
    expect(changes).toEqual([true]);
    writing = false;
    await advance(60000);
    expect(changes).toEqual([true, false]);
    reads.calls.reset();
    await advance(60000);
    expect(reads).not.toHaveBeenCalled();
  });

  it("rechecks writers while the watcher is unavailable and returns to idle on recovery", async () => {
    const report = spyOn(console, "error");
    const reads = spyOn(index, "rows").and.callThrough();
    await observe();
    events.emit("error", new Error("Observation was interrupted"));
    await advance();
    expect(report).toHaveBeenCalledTimes(1);
    await writer.beginWriting("compile", [pdf], undefined, new AbortController().signal);
    await advance(60000);
    expect(changes).toEqual([false, true]);

    writer.endWriting("compile");
    await writer.pendingWrites;
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    await advance();
    expect(changes).toEqual([false, true, false]);
    reads.calls.reset();
    await advance(60000);
    expect(reads).not.toHaveBeenCalled();
  });

  it("does not publish an idle snapshot superseded by another writer during the read", async () => {
    const signal = new AbortController().signal;
    await writer.beginWriting("first", [pdf], undefined, signal);
    await observe();
    expect(changes).toEqual([true]);
    writer.endWriting("first");
    await writer.pendingWrites;
    const pending = Promise.withResolvers();
    const reads = spyOn(index, "rows").and.returnValue(pending.promise);
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    await advance();
    expect(reads).toHaveBeenCalledTimes(1);

    await writer.beginWriting("next", [pdf], undefined, signal);
    reads.and.callThrough();
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    pending.resolve([]);
    await window.flushMicrotasks();
    await advance();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([true]);

    writer.endWriting("next");
    await writer.pendingWrites;
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    await advance();
    expect(changes).toEqual([true, false]);
  });

  it("publishes local profile reservations and releases without a filesystem hint", async () => {
    await observe();
    await index.beginWriting("compile", [], "profile", new AbortController().signal);
    await advance();
    expect(changes).toEqual([false, true]);
    index.endWriting("compile");
    await index.pendingWrites;
    await advance();
    expect(changes).toEqual([false, true, false]);
  });
});
