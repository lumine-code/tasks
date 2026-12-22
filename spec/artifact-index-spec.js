const path = require("node:path");
const temp = require("@lumine-code/fs-temp").track();
const { Emitter } = require("lumine");

describe("Task artifact activity", () => {
  let index, writer, pdf, events, watcher, changes, refreshStarted, writerStateChanged;

  beforeEach(() => {
    // Path resolution and SQLite do real I/O. Keep their refresh timers on the
    // same renderer clock and wait for the notifications they actually produce.
    jasmine.useRealClock();
    const ArtifactIndex = require("../lib/artifact-index");
    const profile = temp.mkdirSync({ dir: lumine.getConfigDirPath(), prefix: "artifact-index-" });
    index = new ArtifactIndex(profile);
    writer = new ArtifactIndex(profile);
    pdf = path.join(profile, "output.pdf");
    changes = [];
    refreshStarted = Promise.withResolvers();
    writerStateChanged = Promise.withResolvers();
    const refresh = index.refresh.bind(index);
    spyOn(index, "refresh").and.callFake(() => {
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
      dispose: jasmine.createSpy("dispose database watch").and.callFake(() => events.dispose()),
    };
    spyOn(lumine.fileWatchClient, "watchFile").and.returnValue(watcher);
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

  it("shares one watch, leaves SQLite idle and releases it with the last listener", async () => {
    const schedule = spyOn(index, "schedule").and.callThrough();
    const reads = spyOn(index, "rows").and.callThrough();
    const first = await observe();
    const second = await observe();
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
    await index.closed;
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
    const rechecked = nextRefreshCompletion();
    writing = false;
    await rechecked;
    expect(changes).toEqual([true, false]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(index.timer).toBeNull();
  });

  it("rechecks writers while the watcher is unavailable and returns to idle on recovery", async () => {
    const report = spyOn(console, "error");
    await observe();
    const afterError = nextRefreshCompletion();
    events.emit("error", new Error("Observation was interrupted"));
    await afterError;
    expect(report).toHaveBeenCalledTimes(1);
    const active = writerStateChanged.promise;
    await writer.beginWriting("compile", [pdf], undefined, new AbortController().signal);
    await active;
    expect(changes).toEqual([false, true]);

    const inactive = writerStateChanged.promise;
    writer.endWriting("compile");
    await writer.pendingWrites;
    const recovered = nextRefreshCompletion();
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    await Promise.all([inactive, recovered]);
    expect(changes).toEqual([false, true, false]);
    expect(index.timer).toBeNull();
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
    const reading = refreshStarted.promise;
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    const { completion } = await reading;
    expect(reads).toHaveBeenCalledTimes(1);

    await writer.beginWriting("next", [pdf], undefined, signal);
    reads.and.callThrough();
    const reread = nextRefreshCompletion();
    events.emit("invalidate", { path: index.filePath, generation: 2 });
    pending.resolve([]);
    await Promise.all([completion, reread]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(changes).toEqual([true]);

    writer.endWriting("next");
    await writer.pendingWrites;
    const released = nextRefreshCompletion();
    events.emit("change", [{ action: "updated", path: index.filePath }]);
    await released;
    expect(changes).toEqual([true, false]);
  });

  it("publishes local profile reservations and releases without a filesystem hint", async () => {
    await observe();
    const active = writerStateChanged.promise;
    await index.beginWriting("compile", [], "profile", new AbortController().signal);
    await active;
    expect(changes).toEqual([false, true]);
    const inactive = writerStateChanged.promise;
    index.endWriting("compile");
    await index.pendingWrites;
    await inactive;
    expect(changes).toEqual([false, true, false]);
  });
});
