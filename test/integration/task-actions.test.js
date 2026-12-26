const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

describe("Task execution actions", () => {
  let manager, provider, registration, children, spawn, reportError;
  const source = path.join(__dirname, "action.source");
  const secondSource = path.join(__dirname, "second-action.source");
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const plan = () => ({ cmd: "task-action-fixture", args: [], cwd: __dirname });
  const descriptor = (run = mock.fn()) => ({
    id: "open-result",
    label: "Open result",
    description: "Open this execution's output.",
    run,
  });

  beforeEach((t) => {
    manager = new (require("../../lib/task-manager"))();
    children = [];
    const realSpawn = childProcess.spawn.bind(childProcess);
    spawn = t.mock.method(childProcess, "spawn", (command, args, options) => {
      if (command !== "task-action-fixture") return realSpawn(command, args, options);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = (signal) => {
        queueMicrotask(() => child.emit("close", null, signal));
        return true;
      };
      children.push(child);
      return child;
    });
    reportError = t.mock.method(lumine.notifications, "addError", () => {});
    provider = {
      id: "task-action-fixture",
      name: "Action fixture",
      supports: () => true,
      prepare: t.mock.fn(plan),
      collectResult: t.mock.fn(
        (
          (value) => () =>
            value
        )({}),
      ),
    };
    registration = manager.registerProvider(provider);
  });

  afterEach(async () => {
    manager.dispose();
    for (const child of children) child.emit("close", 0, null);
    await lumine.fileWatchClient.settlePendingTeardown();
    await tick();
  });

  function run(filePath = source) {
    return manager.run({ providerId: provider.id, filePath });
  }

  async function started(filePath = source) {
    const job = run(filePath);
    await window.conditionPromise(() => Boolean(job.process), "the action fixture to start");
    return job;
  }

  async function complete(filePath = source, { code = 0, signal = null } = {}) {
    const job = await started(filePath);
    job.process.emit("close", code, signal);
    await job.completion;
    return job;
  }

  it("exposes detached metadata without exposing callbacks or performing work during queries", async () => {
    const action = descriptor();
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete();
    const metadata = manager.getActions(job);
    assert.deepEqual(metadata, [
      {
        id: "open-result",
        label: "Open result",
        description: "Open this execution's output.",
      },
    ]);
    assert.equal(job.actions, undefined);
    assert.equal(metadata[0].run, undefined);
    metadata[0].label = "Consumer replacement";
    metadata.push({ id: "injected", label: "Injected action" });
    assert.deepEqual(manager.getActions(job), [
      {
        id: "open-result",
        label: "Open result",
        description: "Open this execution's output.",
      },
    ]);
    assert.equal(provider.prepare.mock.callCount(), 1);
    assert.equal(provider.collectResult.mock.callCount(), 1);
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(action.run.mock.callCount(), 0);
  });

  const invalidActions = [
    ["a non-array action list", () => ({ id: "open-result" })],
    ["an empty descriptor", () => [null]],
    ["a sparse action list", () => new Array(1)],
    ["a missing action id", () => [{ ...descriptor(), id: undefined }]],
    ["an empty action id", () => [{ ...descriptor(), id: "" }]],
    ["an empty label", () => [{ ...descriptor(), label: "" }]],
    ["a non-string description", () => [{ ...descriptor(), description: 123 }]],
    ["a missing callback", () => [{ ...descriptor(), run: undefined }]],
    ["duplicate action ids", () => [descriptor(), descriptor()]],
  ];
  for (const [name, actions] of invalidActions) {
    it(`rejects ${name} without publishing a partial action list`, async () => {
      provider.collectResult.mock.mockImplementation(() => ({ actions: actions() }));
      const job = await complete();
      assert.equal(job.state, "failed");
      assert.ok(job.error instanceof Error);
      assert.match(job.error.message, /action/i);
      assert.deepEqual(manager.getActions(job), []);
      assert.equal(await manager.runAction(job, "open-result"), false);
    });
  }

  it("does not expose or dispatch actions until execution and result collection finish", async () => {
    let releasePreparation, releaseCollection;
    const action = descriptor();
    provider.prepare.mock.mockImplementation(
      () => new Promise((resolve) => (releasePreparation = resolve)),
    );
    provider.collectResult.mock.mockImplementation(
      () => new Promise((resolve) => (releaseCollection = resolve)),
    );
    const job = run();
    assert.equal(job.state, "preparing");
    assert.deepEqual(manager.getActions(job), []);
    assert.equal(await manager.runAction(job, action.id), false);
    await tick();
    releasePreparation(plan());
    await window.conditionPromise(() => Boolean(job.process), "preparation to complete");
    assert.equal(job.state, "running");
    assert.deepEqual(manager.getActions(job), []);
    assert.equal(await manager.runAction(job, action.id), false);
    job.process.emit("close", 0, null);
    await window.conditionPromise(() => Boolean(releaseCollection), "collection to wait");
    assert.equal(job.state, "collecting");
    assert.deepEqual(manager.getActions(job), []);
    assert.equal(await manager.runAction(job, action.id), false);
    releaseCollection({ actions: [action] });
    await job.completion;
    assert.equal(await manager.runAction(job, action.id), true);
    assert.equal(action.run.mock.callCount(), 1);
  });

  it("runs the retained historical execution's action after a newer execution replaces the latest result", async () => {
    const received = [];
    provider.collectResult.mock.mockImplementation(({ job }) => ({
      actions: [descriptor((selected) => received.push([job, selected]))],
    }));
    const first = await complete();
    const second = await complete();
    assert.equal(manager.getJob({ providerId: provider.id, filePath: source }), second);
    assert.equal(await manager.runAction(first, "open-result"), true);
    assert.equal(await manager.runAction(second, "open-result"), true);
    assert.deepEqual(received, [
      [first, first],
      [second, second],
    ]);
    assert.deepEqual(manager.getJobs(), [first, second]);
    assert.equal(spawn.mock.callCount(), 2);
    assert.equal(reportError.mock.callCount(), 0);
  });

  it("rejects a copied job or unknown action instead of resolving another execution by id", async () => {
    const action = descriptor();
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete();
    const copy = { ...job };
    assert.deepEqual(manager.getActions(copy), []);
    assert.equal(await manager.runAction(copy, action.id), false);
    assert.equal(await manager.runAction(job, "unknown-action"), false);
    assert.equal(action.run.mock.callCount(), 0);
    assert.equal(reportError.mock.callCount(), 0);
  });

  it("does not revive old actions when a replacement provider reuses the same id", async () => {
    const oldAction = descriptor();
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [oldAction] }),
    );
    const previous = await complete();
    registration.dispose();
    const replacementAction = descriptor();
    registration = manager.registerProvider({
      ...provider,
      collectResult: () => ({ actions: [replacementAction] }),
    });
    const current = await complete();

    assert.ok(manager.getJobs().includes(previous));
    assert.deepEqual(manager.getActions(previous), []);
    assert.equal(await manager.runAction(previous, oldAction.id), false);
    assert.equal(oldAction.run.mock.callCount(), 0);
    assert.equal(replacementAction.run.mock.callCount(), 0);
    assert.equal(await manager.runAction(current, replacementAction.id), true);
    assert.equal(replacementAction.run.mock.callCount(), 1);
  });

  it("preserves a replacement provider's work when an abort listener registers it during unregistration", async () => {
    let replacementJob,
      listening = false;
    const diagnostic = {
      severity: "warning",
      excerpt: "Replacement report",
      location: {
        file: source,
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };
    const replacement = {
      ...provider,
      name: "Replacement provider",
      collectResult: () => ({ diagnostics: [diagnostic] }),
    };
    const action = descriptor((_job, signal) => {
      signal.addEventListener("abort", () => {
        registration = manager.registerProvider(replacement);
        replacementJob = run();
      });
      listening = true;
      return new Promise(() => {});
    });
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const previous = await complete();
    const pending = manager.runAction(previous, action.id);
    await window.conditionPromise(() => listening, "the action's abort listener to attach");

    registration.dispose();

    assert.notEqual(replacementJob, undefined);
    assert.equal(replacementJob.state, "preparing");
    assert.equal(await pending, false);
    await window.conditionPromise(
      () => Boolean(replacementJob.process || replacementJob.finishedAt),
      "the replacement execution to start or finish",
    );
    assert.equal(replacementJob.state, "running");
    replacementJob.process?.emit("close", 0, null);
    await replacementJob.completion;
    assert.equal(replacementJob.state, "passed");
    assert.equal(manager.providers.get(provider.id).provider, replacement);
    assert.deepEqual(manager.getMessages(), [diagnostic]);
    assert.deepEqual(manager.getActions(previous), []);
    assert.equal(reportError.mock.callCount(), 0);
  });

  it("invokes one pending action once when both presentation surfaces request it", async (t) => {
    let release;
    const callback = t.mock.fn(() => new Promise((resolve) => (release = resolve)));
    const action = descriptor(callback);
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete();
    const pending = manager.runAction(job, action.id);
    await window.conditionPromise(() => Boolean(release), "the first action invocation to wait");

    assert.equal(await manager.runAction(job, action.id), false);
    assert.equal(callback.mock.callCount(), 1);
    release();
    assert.equal(await pending, true);
    callback.mock.mockImplementation(() => undefined);
    assert.equal(await manager.runAction(job, action.id), true);
    assert.equal(callback.mock.callCount(), 2);
    assert.equal(reportError.mock.callCount(), 0);
  });

  it("allows an unavailable handler to return false without reporting an error or consuming its action", async (t) => {
    const callback = t.mock.fn(
      (
        (values) => () =>
          values.shift()
      )([false, true]),
    );
    const action = descriptor(callback);
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete();

    assert.equal(await manager.runAction(job, action.id), false);
    assert.deepEqual(
      manager.getActions(job).map((metadata) => metadata.id),
      [action.id],
    );
    assert.equal(await manager.runAction(job, action.id), true);
    assert.equal(callback.mock.callCount(), 2);
    assert.equal(job.state, "passed");
    assert.equal(reportError.mock.callCount(), 0);
  });

  for (const retirement of ["log removal", "history pruning", "provider retirement", "disposal"]) {
    it(`aborts pending actions on ${retirement} and ignores a later handler rejection`, async () => {
      let reject, actionSignal;
      const action = descriptor((_job, signal) => {
        actionSignal = signal;
        return new Promise((_resolve, fail) => (reject = fail));
      });
      provider.collectResult.mock.mockImplementation(
        (
          (value) => () =>
            value
        )({ actions: [action] }),
      );
      const job = await complete();
      const pending = manager.runAction(job, action.id);
      await window.conditionPromise(() => Boolean(actionSignal), "the action callback to start");
      assert.equal(actionSignal.aborted, false);

      if (retirement === "log removal") assert.equal(manager.removeLog(job.id), true);
      else if (retirement === "history pruning") {
        lumine.config.set("tasks.maxHistory", 1);
        await complete(secondSource);
      } else if (retirement === "provider retirement") registration.dispose();
      else manager.dispose();

      assert.equal(actionSignal.aborted, true);
      assert.equal(await pending, false);
      assert.deepEqual(manager.getActions(job), []);
      assert.equal(await manager.runAction(job, action.id), false);
      reject(new Error("Retired action failed later"));
      await tick();
      assert.equal(reportError.mock.callCount(), 0);
    });
  }

  it("reports synchronous and asynchronous action failures without changing the completed job", async () => {
    const synchronous = {
      ...descriptor(() => {
        throw new Error("Synchronous output failure");
      }),
      id: "sync-failure",
    };
    const asynchronous = {
      ...descriptor(() => Promise.reject(new Error("Asynchronous output failure"))),
      id: "async-failure",
    };
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [synchronous, asynchronous] }),
    );
    const job = await complete();
    const text = job.log.getText();

    assert.equal(await manager.runAction(job, synchronous.id), false);
    assert.equal(await manager.runAction(job, asynchronous.id), false);

    assert.equal(reportError.mock.callCount(), 2);
    assert.ok(reportError.mock.calls[0].arguments[1].detail.includes("Synchronous output failure"));
    assert.ok(
      reportError.mock.calls[1].arguments[1].detail.includes("Asynchronous output failure"),
    );
    assert.equal(job.state, "passed");
    assert.equal(job.error, null);
    assert.equal(job.log.getText(), text);
    assert.deepEqual(manager.getJobs(), [job]);
  });

  it("reports a null throw as an action failure instead of rejecting the dispatch promise", async () => {
    const action = descriptor(() => {
      throw null;
    });
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete();

    assert.equal(await manager.runAction(job, action.id), false);

    assert.equal(reportError.mock.callCount(), 1);
    assert.equal(reportError.mock.calls.at(-1).arguments[1].detail, "null");
    assert.equal(job.state, "passed");
    assert.equal(job.error, null);
  });

  it("allows a collected cancelled result action with a signal separate from process execution", async () => {
    const action = descriptor();
    provider.collectResult.mock.mockImplementation(
      (
        (value) => () =>
          value
      )({ actions: [action] }),
    );
    const job = await complete(source, { code: null, signal: "SIGTERM" });
    assert.equal(job.state, "cancelled");

    assert.equal(await manager.runAction(job, action.id), true);

    assert.equal(action.run.mock.callCount(), 1);
    const [selected, signal] = action.run.mock.calls.at(-1).arguments;
    assert.equal(selected, job);
    assert.notEqual(signal, job.controller.signal);
    assert.equal(signal.aborted, false);
    assert.equal(reportError.mock.callCount(), 0);
  });
});
