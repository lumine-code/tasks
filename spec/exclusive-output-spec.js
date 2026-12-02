const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");

describe("Exclusive task output", () => {
  const firstSource = path.join(__dirname, "first.tex");
  const secondSource = path.join(__dirname, "second.tex");
  const sharedOutput = path.join(__dirname, "shared");
  let first, second, provider, prepare, spawn;

  beforeEach(() => {
    jasmine.useRealClock();
    const TaskManager = require("../lib/task-manager");
    first = new TaskManager();
    second = new TaskManager();
    prepare = jasmine.createSpy("prepare").and.returnValue({ cmd: "compiler" });
    provider = {
      id: "compiler",
      name: "Compiler",
      supports: () => true,
      getExclusiveOutput: () => sharedOutput,
      prepare,
    };
    first.registerProvider(provider);
    second.registerProvider(provider);
    spawn = spyOn(childProcess, "spawn").and.callFake(() => {
      const child = new EventEmitter();
      child.kill = () => child.emit("close", null, "SIGTERM");
      return child;
    });
  });

  afterEach(async () => {
    first.dispose();
    second.dispose();
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  const run = (manager, filePath, reason) =>
    manager.run({ providerId: "compiler", filePath, reason });
  const started = (job) =>
    window.conditionPromise(() => Boolean(job.process), "the compiler fixture to start");

  it("holds the same output through collection across distinct managers and sources", async () => {
    let finishCollecting;
    provider.collectResult = () => new Promise((resolve) => (finishCollecting = resolve));
    const owner = run(first, firstSource);
    await started(owner);
    const queued = run(second, secondSource);
    owner.process.emit("close", 0, null);
    expect(owner.state).toBe("collecting");
    expect(queued.state).toBe("preparing");
    expect(prepare).toHaveBeenCalledTimes(1);
    finishCollecting();
    await owner.completion;
    await started(queued);
    queued.process.emit("close", 0, null);
    finishCollecting();
    await queued.completion;
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("allows unrelated outputs while a cancelled waiter has a successor", async () => {
    provider.getExclusiveOutput = (filePath) =>
      filePath === secondSource ? secondSource.slice(0, -4) : sharedOutput;
    const owner = run(first, firstSource);
    await started(owner);
    const queued = run(second, firstSource);
    const independent = run(second, secondSource);
    await started(independent);
    expect(queued.state).toBe("preparing");
    queued.stop();
    const next = run(second, firstSource);
    await queued.completion;
    expect(next.process).toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
    owner.process.emit("close", 0, null);
    independent.process.emit("close", 0, null);
    await started(next);
    next.process.emit("close", 0, null);
    await Promise.all([owner.completion, independent.completion, next.completion]);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it("allows shared reservations until a task needs the same output guard exclusively", async () => {
    const guard = path.join(__dirname, "compiler-output-guard");
    const shared = [{ path: guard, mode: "shared" }];
    const exclusive = [guard];
    let releaseFirst, releaseSecond;
    const firstLock = first.withOutputLocks(
      shared,
      () => new Promise((resolve) => (releaseFirst = resolve)),
    );
    const secondLock = second.withOutputLocks(
      [...shared, sharedOutput],
      () => new Promise((resolve) => (releaseSecond = resolve)),
    );
    await window.conditionPromise(
      () => Boolean(releaseFirst && releaseSecond),
      "the shared reservations to coexist",
    );
    const acquire = jasmine.createSpy("exclusive operation");
    const waiter = second.withOutputLocks(exclusive, acquire);
    releaseFirst();
    await firstLock;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(acquire).not.toHaveBeenCalled();
    releaseSecond();
    await secondLock;
    await waiter;
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it("releases a partially acquired set when its waiter is cancelled", async () => {
    const earlier = path.join(__dirname, "a-output");
    const later = path.join(__dirname, "z-output");
    let release;
    const hold = first.withOutputLocks(
      [later],
      () => new Promise((resolve) => (release = resolve)),
    );
    await window.conditionPromise(() => Boolean(release), "the later output to be held");
    const controller = new AbortController();
    const acquire = jasmine.createSpy("cancelled operation");
    const cancelled = second.withOutputLocks([later, earlier], acquire, {
      signal: controller.signal,
    });
    const rejection = expectAsync(cancelled).toBeRejected();
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await rejection;
    await first.withOutputLocks([earlier], () => expect(acquire).not.toHaveBeenCalled());
    release();
    await hold;
  });

  it("records the trigger, compiler PID and absolute paths after a successful spawn", async () => {
    prepare.and.returnValue({ cmd: "compiler", traceProcess: true });
    const trace = spyOn(console, "log");
    const job = run(first, firstSource, "save");
    await started(job);
    job.process.pid = 1234;
    job.process.emit("spawn");
    job.process.emit("close", 0, null);
    await job.completion;
    expect(trace).toHaveBeenCalledTimes(2);
    const [startEntry, finishEntry] = trace.calls
      .allArgs()
      .map(([line]) => JSON.parse(line.slice("[Tasks] ".length)));
    const { time, ...start } = startEntry;
    expect(start).toEqual({
      event: "started",
      pid: 1234,
      rendererPid: process.pid,
      trigger: "save",
      input: firstSource,
      cwd: __dirname,
      outputDirectory: __dirname,
      outputName: "shared",
    });
    expect(finishEntry).toEqual({ ...start, event: "finished", time: finishEntry.time });
    expect(Date.parse(time)).toBeGreaterThan(0);
    expect(Date.parse(finishEntry.time)).toBeGreaterThanOrEqual(Date.parse(time));
    expect(job.log.getText()).toContain(trace.calls.first().args[0]);
  });
});
