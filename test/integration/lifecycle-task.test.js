const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

describe("Tasks task generation and shutdown", () => {
  let manager, provider, registration, children, spawn, sweep;
  const source = path.join(__dirname, "lifecycle.source");
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach((t) => {
    manager = new (require("../../lib/task-manager"))();
    children = [];
    sweep = null;
    spawn = t.mock.fn(() => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = t.mock.fn(() => true);
      children.push(child);
      return child;
    });
    const nativeSpawn = childProcess.spawn;
    t.mock.method(childProcess, "spawn", (command, ...args) => {
      if (command === "fixture") return spawn(command, ...args);
      if (sweep && command === "taskkill" && args[0]?.[1] === "4321") return sweep;
      return nativeSpawn(command, ...args);
    });
    provider = {
      id: "lifecycle",
      name: "Lifecycle",
      supports: () => true,
      prepare: () => ({ cmd: "fixture", args: [], cwd: __dirname }),
      collectResult: () => ({ diagnostics: [] }),
    };
    registration = manager.registerProvider(provider);
  });

  afterEach(async () => {
    manager.dispose();
    for (const child of children) {
      child.emit("close", null, "SIGTERM");
      child.stdout.destroy();
      child.stderr.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    await tick();
  });

  const run = () => manager.run({ providerId: "lifecycle", filePath: source });
  const started = (job) =>
    window.conditionPromise(() => Boolean(job.process), "the lifecycle fixture to start");

  it("starts a replacement provider while the previous generation is still terminating", async () => {
    const old = run();
    await started(old);
    registration.dispose();
    const newer = manager.registerProvider({ ...provider, name: "New generation" });
    const current = run();
    assert.notEqual(current, old);
    assert.equal(current.name, "New generation");
    await started(current);
    assert.equal(children.length, 2);
    children[0].emit("close", 1, null);
    await old.completion;
    assert.equal(old.state, "cancelled");
    assert.equal(manager.getJob({ providerId: "lifecycle", filePath: source }), current);
    assert.equal(current.state, "running");
    children[1].emit("close", 0, null);
    await current.completion;
    assert.equal(current.state, "passed");
    newer.dispose();
  });

  it("starts a new manual request after cancellation before the old transport closes", async () => {
    const old = run();
    await started(old);
    old.stop();
    const next = run();
    assert.notEqual(next, old);
    await started(next);
    assert.equal(children.length, 2);
    children[0].emit("close", null, "SIGTERM");
    children[1].emit("close", 0, null);
    await Promise.all([old.completion, next.completion]);
    assert.equal(next.state, "passed");
  });

  it("declines callback-created jobs and providers while disposal settles accepted work", async () => {
    let attempted = "not called";
    let replacement;
    manager.onDidFinishJob(() => {
      attempted = run();
      replacement = manager.registerProvider({ ...provider, id: "replacement" });
    });
    const job = run();
    manager.dispose();
    await job.completion;
    await tick();
    assert.equal(attempted, null);
    assert.deepEqual(manager.getJobs(), []);
    assert.ok(manager.providers.size === 0);
    assert.equal(job.state, "cancelled");
    assert.equal(spawn.mock.callCount(), 0);
    replacement.dispose();
  });

  it("does not add a queued save to a newer job accepted by a terminal listener", async () => {
    const first = run();
    await started(first);
    manager.run({ providerId: "lifecycle", filePath: source, reason: "save" });
    let next;
    const lease = manager.onDidFinishJob((job) => {
      if (job === first) next = run();
    });
    children[0].emit("close", 0, null);
    await first.completion;
    await window.conditionPromise(
      () => Boolean(next?.process),
      "the terminal listener's task to start",
    );
    assert.notEqual(next, first);
    children[1].emit("close", 0, null);
    await next.completion;
    await tick();
    assert.equal(children.length, 2);
    lease.dispose();
  });

  it("does not let observation callbacks reopen watchers during disposal", () => {
    const request = { providerId: "lifecycle", filePath: source };
    assert.equal(manager.setObserved(request, true), true);
    let attempted;
    manager.onDidChangeObserved(({ enabled }) => {
      if (!enabled) attempted = manager.setObserved(request, true);
    });
    manager.dispose();
    assert.equal(attempted, false);
    assert.deepEqual(manager.getObserved(), []);
  });

  it("holds window unload for an exclusive compiler and resumes requests on veto", async () => {
    provider.getExclusiveOutput = () => path.join(__dirname, "lifecycle-output");
    const job = run();
    await started(job);
    const child = job.process;
    const unload = new AbortController();
    const retirement = manager.prepareToUnloadWindow(unload.signal);
    let ready = false;
    retirement.then(() => (ready = true));
    await tick();
    assert.equal(ready, false);
    assert.ok(child.kill.mock.callCount() > 0);
    assert.equal(run(), null);

    child.emit("close", null, "SIGTERM");
    await retirement;
    assert.equal(job.state, "cancelled");
    assert.equal(run(), null);

    unload.abort();
    const next = run();
    await started(next);
    next.process.emit("close", 0, null);
    await next.completion;
  });

  it("waits for exclusive work before package deactivation completes", async () => {
    const main = (await lumine.packages.activatePackage("tasks")).mainModule;
    main.manager.registerProvider({
      ...provider,
      getExclusiveOutput: () => path.join(__dirname, "package-deactivation-output"),
    });
    const job = main.manager.run({ providerId: provider.id, filePath: source });
    await started(job);
    const child = job.process;
    let retired = false;
    const deactivation = lumine.packages.deactivatePackage("tasks").then(() => (retired = true));
    try {
      await window.conditionPromise(() => child.kill.mock.callCount() > 0, "the shutdown signal");
      assert.equal(retired, false);
      assert.equal(lumine.packages.getPackageLifecycleState("tasks"), "deactivating");
    } finally {
      child.emit("close", null, "SIGTERM");
      await deactivation;
    }
    assert.equal(job.state, "cancelled");
  });

  it("includes a running asynchronous output operation in the window unload drain", async () => {
    let enter, finish;
    const entered = new Promise((resolve) => (enter = resolve));
    const pending = new Promise((resolve) => (finish = resolve));
    const output = path.join(__dirname, "asynchronous-cleanup-output");
    const cleanup = manager.withOutputLocks([output], () => {
      enter();
      return pending;
    });
    await entered;
    const unload = new AbortController();
    let ready = false;
    const retirement = manager.prepareToUnloadWindow(unload.signal).then(() => (ready = true));
    try {
      await tick();
      assert.equal(ready, false);
      await assert.rejects(
        manager.withOutputLocks([output], () => {}),
        (error) => error instanceof Error && error.message === "Tasks is shutting down.",
      );
    } finally {
      finish();
      await Promise.all([cleanup, retirement]);
    }
    assert.equal(ready, true);
  });

  it("cancels a job still discovering its output reservations during window unload", async () => {
    const { promise: entered, resolve: enter } = Promise.withResolvers();
    const { promise: description, resolve: finishDescription } = Promise.withResolvers();
    provider.describeExecution = () => {
      enter();
      return description;
    };
    const job = run();
    await entered;
    const unload = new AbortController();
    await manager.prepareToUnloadWindow(unload.signal);
    assert.equal(job.state, "cancelled");
    finishDescription({ cmd: "fixture", outputLocks: [path.join(__dirname, "unload-output")] });
    await tick();
    assert.equal(spawn.mock.callCount(), 0);
  });

  if (process.platform === "win32") {
    it("keeps refusing graceful unload when an exclusive compiler tree cannot be verified", async (t) => {
      provider.getExclusiveOutput = () => path.join(__dirname, "unverified-shutdown-output");
      const release = t.mock.fn();
      provider.retireExecution = t.mock.fn();
      t.mock.method(
        require("../../lib/output-lease"),
        "acquireOutputLocks",
        (
          (value) => () =>
            Promise.resolve(value)
        )({ release }),
      );
      const job = run();
      await started(job);
      const child = job.process;
      child.pid = 4321;
      sweep = new EventEmitter();
      const unload = new AbortController();
      const retirement = manager.prepareToUnloadWindow(unload.signal);
      child.emit("close", 0, null);
      sweep.emit("close", 128, null);

      await assert.rejects(
        retirement,
        (error) => error instanceof Error && /taskkill 128/.test(error.message),
      );
      assert.deepEqual(
        release.mock.calls.map((call) => call.arguments),
        [[job.terminationError]],
      );
      assert.equal(provider.retireExecution.mock.callCount(), 0);
      unload.abort();
      const retry = new AbortController();
      await assert.rejects(
        manager.prepareToUnloadWindow(retry.signal),
        (error) => error instanceof Error && /taskkill 128/.test(error.message),
      );
      retry.abort();
    });
  }

  it("kills a POSIX descendant that ignores SIGTERM after its compiler parent exits", async (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX process groups are exercised on Linux and macOS.");
      return;
    }
    const descendantSource = [
      "process.on('SIGTERM',()=>{});",
      "process.stdout.write('ready\\n');",
      "setInterval(()=>{},1000);",
    ].join("\n");
    provider.prepare = () => ({
      cmd: "node",
      args: [
        "-e",
        [
          "const cp = require('node:child_process');",
          `const child = cp.spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], {stdio:['ignore','pipe','ignore']});`,
          "child.stdout.once('data',()=>{console.log(child.pid);child.stdout.destroy()});",
          "setInterval(()=>{},1000)",
        ].join(""),
      ],
    });
    const job = run();
    let descendant;
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await window.conditionPromise(
        () => /^\d+\r?\n/.test(job.stdout),
        "compiler descendant ready",
      );
      descendant = Number.parseInt(job.stdout, 10);
      assert.equal(alive(descendant), true);
      job.stop();
      await job.completion;
      await window.conditionPromise(() => !alive(descendant), "SIGTERM-resistant descendant exit");
      assert.equal(job.state, "cancelled");
    } finally {
      job.stop();
      if (descendant && alive(descendant)) process.kill(descendant, "SIGKILL");
    }
  });
});
