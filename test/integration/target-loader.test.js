const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const YamlLoader = require("../../lib/yaml-loader");
const {
  DEFAULT_CONFIG_PATH,
  normalizeConfigFiles,
  isConfigPath,
  expandTarget,
  findConfigs,
  loadConfigTargets,
  normalizeTarget,
  targetsFromDocument,
} = require("../../lib/target-loader");

describe("tasks configuration loader", () => {
  let directory;
  // The runner removes its private profile even when Electron skips process exit hooks.
  const fixtureDirectory = (prefix) =>
    fs.realpathSync.native(fs.mkdtempSync(path.join(lumine.getConfigDirPath(), prefix)));
  beforeEach(() => {
    directory = fixtureDirectory("lumine-tasks-configs-");
  });

  function writeConfig(relativeDirectory, document, filename = DEFAULT_CONFIG_PATH) {
    const configPath = path.join(directory, relativeDirectory, filename);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      typeof document === "string" ? document : JSON.stringify(document),
    );
    return configPath;
  }

  it("keeps the canonical config first and normalizes unique additional relative paths", () => {
    assert.equal(DEFAULT_CONFIG_PATH, ".lumine/tasks.json");
    assert.deepEqual(normalizeConfigFiles(), [DEFAULT_CONFIG_PATH]);
    assert.deepEqual(
      normalizeConfigFiles([
        "tasks.json",
        "./config\\tasks.yaml",
        "config/./tasks.yaml",
        DEFAULT_CONFIG_PATH,
      ]),
      [DEFAULT_CONFIG_PATH, "tasks.json", "config/tasks.yaml"],
    );
    assert.deepEqual(normalizeConfigFiles(["project.tasks"]), [
      DEFAULT_CONFIG_PATH,
      "project.tasks",
    ]);
    if (process.platform === "win32")
      assert.deepEqual(normalizeConfigFiles([".LUMINE/TASKS.JSON"]), [DEFAULT_CONFIG_PATH]);
  });

  it("rejects invalid additional config settings before discovery", async (t) => {
    for (const value of [
      null,
      "tasks.json",
      {},
      [null],
      [3],
      [""],
      [" "],
      ["/tasks.json"],
      ["C:\\tasks.json"],
      ["C:tasks.json"],
      ["\\\\server\\tasks.json"],
      ["../tasks.json"],
      ["config/../tasks.json"],
      ["**/tasks.json"],
      ["tasks?.json"],
      ["[tasks].json"],
      ["{tasks,build}.json"],
      ["bad\0.json"],
      ["configs/"],
      ["."],
    ])
      assert.throws(
        () => normalizeConfigFiles(value),
        (error) => error instanceof TypeError && /additionalFiles/.test(error.message),
      );
    const crawl = t.mock.method(lumine.project, "crawl", () => {});
    await assert.rejects(
      loadConfigTargets(directory, { additionalFiles: ["../tasks.json"] }),
      (error) => error instanceof TypeError && /additionalFiles\[0\]/.test(error.message),
    );
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("matches exact trailing segments and requires explicit basename matching", () => {
    assert.equal(isConfigPath(path.join(directory, "nested", ".lumine", "tasks.json")), true);
    assert.equal(isConfigPath("C:\\project\\nested\\.lumine\\tasks.json"), true);
    for (const candidate of [
      "tasks.json",
      "nested/tasks.json",
      "not.lumine/tasks.json",
      ".lumine/tasks.json.bak",
      ".lumine/nested/tasks.json",
      ".lumine/tasks.json/other",
    ])
      assert.equal(isConfigPath(candidate), false);
    const configured = normalizeConfigFiles(["config/tasks.json"]);
    assert.equal(isConfigPath("nested/config/tasks.json", configured), true);
    assert.equal(isConfigPath("nested/other-config/tasks.json", configured), false);
    assert.equal(isConfigPath("nested/tasks.json", normalizeConfigFiles(["tasks.json"])), true);
    assert.equal(isConfigPath("nested/mytasks.json", normalizeConfigFiles(["tasks.json"])), false);
  });

  it("loads canonical root and nested configurations in deterministic order", async () => {
    writeConfig("z/deep", { tasks: [{ name: "Last", cmd: "node" }] });
    writeConfig("", { name: "Root", cmd: "node" });
    writeConfig("a", [
      { name: "First", cmd: "node" },
      { name: "Second", cmd: "node" },
    ]);
    writeConfig("", "not a configured JSON document", "tasks.json");
    writeConfig("", "not a configured JSON document", ".lumine-build.json");
    const targets = await loadConfigTargets(directory);
    assert.deepEqual(
      targets.map((target) => target.name),
      ["Root", "First", "Second", "Last"],
    );
    assert.deepEqual(
      targets.map((target) => target.source),
      [
        ".lumine/tasks.json",
        "a/.lumine/tasks.json",
        "a/.lumine/tasks.json",
        "z/deep/.lumine/tasks.json",
      ],
    );
  });

  it("merges every configured file without format precedence or duplicate canonical reads", async () => {
    writeConfig("", { tasks: [{ name: "Canonical root", cmd: "node" }] });
    writeConfig("", { name: "JSON extra", cmd: "node" }, "tasks.json");
    writeConfig("", "tasks:\n  - name: YAML extra\n    cmd: node\n", ".lumine/tasks.yaml");
    writeConfig("nested", { name: "Canonical nested", cmd: "node" });
    writeConfig("nested", { name: "JSON nested extra", cmd: "node" }, "tasks.json");
    const options = { additionalFiles: ["tasks.json", ".lumine/tasks.yaml", DEFAULT_CONFIG_PATH] };
    assert.equal((await findConfigs(directory, options)).length, 5);
    assert.deepEqual(
      (await loadConfigTargets(directory, options)).map((target) => target.name),
      ["Canonical root", "YAML extra", "Canonical nested", "JSON nested extra", "JSON extra"],
    );
  });

  it("anchors canonical working directories beside .lumine while preserving physical provenance", async () => {
    const configPath = writeConfig("component", {
      tasks: [
        { name: "Default", cmd: "node" },
        { name: "Relative", cmd: "node", cwd: "../work" },
        {
          name: "Expanded",
          cmd: "node",
          cwd: "{CONFIG_DIRECTORY}/out",
          args: ["{PROJECT_PATH}", "{CONFIG_PATH}", "{CONFIG_DIRECTORY}"],
        },
      ],
    });
    const targets = await loadConfigTargets(directory);
    const taskDirectory = path.join(directory, "component");
    const configDirectory = path.dirname(configPath);
    assert.equal(targets[0].cwd, taskDirectory);
    assert.equal(targets[1].cwd, path.join(directory, "work"));
    for (const target of targets) {
      assert.equal(target.configPath, configPath);
      assert.equal(target.configDirectory, configDirectory);
      assert.equal(target.taskDirectory, taskDirectory);
      assert.equal(target.projectPath, directory);
      assert.equal(target.source, "component/.lumine/tasks.json");
    }
    const expanded = expandTarget(targets[2], { projectPath: directory, editor: null });
    assert.equal(expanded.cwd, path.join(configDirectory, "out"));
    assert.deepEqual(expanded.args, [directory, configPath, configDirectory]);
  });

  it("anchors relative expanded cwd to the canonical owning directory", async () => {
    writeConfig("component", { cmd: "node", cwd: "{SELECTION}" });
    const target = (await loadConfigTargets(directory))[0];
    const editor = {
      getPath: () => null,
      getCursorBufferPosition: () => null,
      getSelectedText: () => "chosen",
    };
    assert.equal(
      expandTarget(target, { projectPath: directory, editor }).cwd,
      path.join(directory, "component", "chosen"),
    );
  });

  it("anchors additional files to their containing directory", async () => {
    const configPath = writeConfig(
      "component",
      {
        tasks: [
          { name: "Default", cmd: "node" },
          { name: "Relative", cmd: "node", cwd: "../work" },
        ],
      },
      "configs/extra.json",
    );
    const targets = await loadConfigTargets(directory, { additionalFiles: ["configs/extra.json"] });
    assert.equal(targets[0].cwd, path.dirname(configPath));
    assert.equal(targets[0].taskDirectory, path.dirname(configPath));
    assert.equal(targets[1].cwd, path.join(directory, "component", "work"));
  });

  it("rereads config contents and applies changed additional-file settings without stale results", async () => {
    writeConfig("", { tasks: [{ name: "Canonical", cmd: "node" }] });
    const extra = writeConfig("", { name: "Optional", cmd: "node" }, "extra.json");
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["Canonical"],
    );
    const options = { additionalFiles: ["extra.json"] };
    assert.deepEqual(
      (await loadConfigTargets(directory, options)).map((target) => target.name),
      ["Canonical", "Optional"],
    );
    fs.writeFileSync(extra, JSON.stringify({ tasks: [{ name: "Changed", cmd: "node" }] }));
    assert.deepEqual(
      (await loadConfigTargets(directory, options)).map((target) => target.name),
      ["Canonical", "Changed"],
    );
    fs.unlinkSync(extra);
    assert.deepEqual(
      (await loadConfigTargets(directory, options)).map((target) => target.name),
      ["Canonical"],
    );
  });

  it("deduplicates repeated crawl results and excludes paths outside its workspace root", async (t) => {
    const config = writeConfig("", { cmd: "node" });
    const outside = path.join(path.dirname(directory), ".lumine", "tasks.json");
    t.mock.method(lumine.project, "crawl", ({ didFindPaths }) => {
      didFindPaths([config, outside, config]);
      didFindPaths([config]);
      return Promise.resolve();
    });
    assert.deepEqual(await findConfigs(directory, { additionalFiles: ["tasks.json"] }), [config]);
  });

  it("honors project ignored-name and VCS-ignore policies for nested canonical configs", async () => {
    fs.mkdirSync(path.join(directory, ".git"));
    fs.writeFileSync(path.join(directory, ".gitignore"), "ignored/\n");
    writeConfig("ignored", { name: "VCS ignored", cmd: "node" });
    writeConfig("generated", { name: "Core ignored", cmd: "node" });
    writeConfig("visible/nested", { name: "Visible", cmd: "node" });
    lumine.config.set("core.ignoredNames", ["generated"]);
    lumine.config.set("core.excludeVcsIgnoredPaths", true);
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["Visible"],
    );
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["VCS ignored", "Visible"],
    );
  });

  it("always excludes dependency and VCS metadata directories", async () => {
    for (const name of [
      "node_modules",
      ".git",
      ".hg",
      ".svn",
      ".bzr",
      "_darcs",
      "CVS",
      ".jj",
      ".pijul",
    ])
      writeConfig(`nested/${name}/internal`, { name, cmd: "node" });
    writeConfig("ordinary", { name: "Ordinary", cmd: "node" });
    lumine.config.set("core.ignoredNames", []);
    lumine.config.set("core.excludeVcsIgnoredPaths", false);
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["Ordinary"],
    );
  });

  it("never follows directory symlinks or Windows junctions even when core follows links", async () => {
    writeConfig("real", { name: "Real", cmd: "node" });
    const outside = fixtureDirectory("lumine-tasks-outside-");
    fs.mkdirSync(path.join(outside, ".lumine"));
    fs.writeFileSync(
      path.join(outside, ".lumine", "tasks.json"),
      '{"name":"Outside","cmd":"node"}',
    );
    const type = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(path.join(directory, "real"), path.join(directory, "alias"), type);
    fs.symlinkSync(outside, path.join(directory, "outside"), type);
    lumine.config.set("core.followSymlinks", true);
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["Real"],
    );
  });

  it("does not open a symlink config even if a crawler reports it", async (t) => {
    const config = writeConfig("", { cmd: "node" });
    const nativeLstat = fsPromises.lstat;
    t.mock.method(fsPromises, "lstat", (candidate, ...args) =>
      candidate === config
        ? Promise.resolve({ isFile: () => true, isSymbolicLink: () => true })
        : nativeLstat(candidate, ...args),
    );
    const read = t.mock.method(fsPromises, "readFile");
    assert.deepEqual(await loadConfigTargets(directory), []);
    assert.equal(
      globalThis.callArgs(read).some(([candidate]) => candidate === config),
      false,
    );
  });

  it("rejects cancellation before starting discovery", async (t) => {
    const crawl = t.mock.method(lumine.project, "crawl", () => {});
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      findConfigs(directory, { signal: controller.signal }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    assert.equal(crawl.mock.callCount(), 0);
  });

  it("cancels an in-flight project crawl without waiting for it to finish", async (t) => {
    let entered, options;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const { promise: crawl, reject } = Promise.withResolvers();
    crawl.cancel = t.mock.fn(() => {
      throw new Error("Unable to cancel crawl");
    });
    t.mock.method(lumine.project, "crawl", (value) => {
      options = value;
      entered();
      return crawl;
    });
    const controller = new AbortController();
    const pending = findConfigs(directory, { signal: controller.signal });
    await started;
    assert.equal(options.inclusion, "**");
    assert.equal(options.followSymlinks, false);
    const reason = new Error("Stop configuration discovery");
    controller.abort(reason);
    await assert.rejects(
      pending,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(reason),
    );
    assert.equal(crawl.cancel.mock.callCount(), 1);
    options.didFindPaths([path.join(directory, ".lumine", "tasks.json")]);
    reject(new Error("Project crawl failed after cancellation"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("can stop processing a large document between batches of tasks", async (t) => {
    const config = writeConfig(
      "",
      Array.from({ length: 1024 }, () => ({ cmd: "node" })),
    );
    const controller = new AbortController();
    const readFile = fsPromises.readFile;
    t.mock.method(fsPromises, "readFile", async (...args) => {
      const contents = await readFile(...args);
      if (args[0] === config) setImmediate(() => controller.abort());
      return contents;
    });
    await assert.rejects(loadConfigTargets(directory, { signal: controller.signal }), {
      name: "AbortError",
    });
  });

  it("does not load another config after cancellation during the first read", async (t) => {
    const first = writeConfig("", { cmd: "node" });
    writeConfig("nested", { cmd: "node" });
    const controller = new AbortController();
    const reason = new Error("Stop reading task configurations");
    const readFile = fsPromises.readFile;
    const reading = t.mock.method(fsPromises, "readFile", async (...args) => {
      const contents = await readFile(...args);
      if (args[0] === first) controller.abort(reason);
      return contents;
    });
    await assert.rejects(
      loadConfigTargets(directory, { signal: controller.signal }),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(reason),
    );
    assert.deepEqual(
      globalThis
        .callArgs(reading)
        .map(([filePath]) => filePath)
        .filter((filePath) => isConfigPath(filePath)),
      [first],
    );
  });

  it("identifies malformed tasks with their project-relative canonical config path", async () => {
    writeConfig("nested", { tasks: [{ cmd: "node", args: "invalid" }] });
    await assert.rejects(
      loadConfigTargets(directory),
      (error) =>
        error instanceof TypeError && /nested\/\.lumine\/tasks\.json.*args/.test(error.message),
    );
  });

  it("loads canonical JSON tasks and validates task collections without a legacy targets wrapper", async () => {
    writeConfig("", {
      tasks: [{ name: "Test", cmd: "node", args: ["--test"], cwd: "sub", env: { MODE: "test" } }],
    });
    const targets = await loadConfigTargets(directory);
    assert.equal(targets[0].name, "Test");
    assert.equal(targets[0].cwd, path.join(directory, "sub"));
    assert.deepEqual(targets[0].env, { MODE: "test" });
    assert.deepEqual(targetsFromDocument({ tasks: [] }, directory, "config"), []);
    assert.throws(
      () => targetsFromDocument({ tasks: {} }, directory, "config"),
      (error) => error instanceof TypeError && /tasks must be an array/.test(error.message),
    );
    assert.throws(
      () => targetsFromDocument({ targets: [{ cmd: "node" }] }, directory, "config"),
      (error) => error instanceof TypeError && /cmd/.test(error.message),
    );
    assert.throws(
      () => targetsFromDocument({ tasks: [null] }, directory, "config"),
      (error) => error instanceof TypeError && /must be an object/.test(error.message),
    );
  });

  it("loads only explicitly configured YAML and keeps JSON independent of its parser", async (t) => {
    const loading = t.mock.method(YamlLoader.prototype, "load");
    writeConfig("", { tasks: [{ name: "JSON", cmd: "node" }] });
    writeConfig("", "name: YAML\ncmd: node\n", ".lumine/tasks.yaml");
    assert.deepEqual(
      (await loadConfigTargets(directory)).map((target) => target.name),
      ["JSON"],
    );
    assert.equal(loading.mock.callCount(), 0);
    const targets = await loadConfigTargets(directory, { additionalFiles: [".lumine/tasks.yaml"] });
    assert.deepEqual(
      targets.map((target) => target.name),
      ["JSON", "YAML"],
    );
    assert.equal(loading.mock.callCount(), 1);
  });

  it("does not parse explicit YAML after cancellation during its import", async (t) => {
    writeConfig("", "name: YAML\ncmd: node\n", "tasks.yaml");
    let release, entered;
    const importing = new Promise((resolve) => {
      entered = resolve;
    });
    const parser = { parse: t.mock.fn() };
    t.mock.method(YamlLoader.prototype, "load", () => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const controller = new AbortController();
    const pending = loadConfigTargets(directory, {
      signal: controller.signal,
      additionalFiles: ["tasks.yaml"],
    });
    await importing;
    controller.abort();
    release(parser);
    await assert.rejects(
      pending,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(controller.signal.reason),
    );
    assert.equal(parser.parse.mock.callCount(), 0);
  });

  it("reports malformed explicit YAML with its relative filename", async () => {
    writeConfig("", "tasks: [\n", ".lumine/tasks.yml");
    await assert.rejects(
      loadConfigTargets(directory, { additionalFiles: [".lumine/tasks.yml"] }),
      (error) => error instanceof SyntaxError && /\.lumine\/tasks.yml:/.test(error.message),
    );
  });

  it("rejects malformed targets with their source name", () => {
    assert.throws(
      () => normalizeTarget({ name: "Missing command" }, directory, "provider"),
      (error) => error instanceof Error && /provider.*cmd/u.test(error.message),
    );
  });

  it("expands output paths from the command cwd in nested task configurations", async () => {
    writeConfig("component", {
      cmd: "node",
      cwd: "{CONFIG_DIRECTORY}/../out",
      artifacts: [
        { path: "{FILE_ACTIVE_NAME}.pdf", kind: "pdf" },
        { path: "{PROJECT_PATH}/summary.json", kind: "json" },
      ],
      outputLocks: [
        "cache.db",
        { path: "{FILE_ACTIVE_PATH}/template", mode: "shared" },
        { scope: "profile" },
      ],
    });
    const [target] = await loadConfigTargets(directory);
    const source = path.join(directory, "source", "annual report.txt");
    const editor = {
      getPath: () => source,
      getCursorBufferPosition: () => ({ row: 0, column: 0 }),
    };
    const plan = expandTarget(target, { editor, projectPath: directory });
    const cwd = path.join(directory, "component", "out");
    assert.equal(plan.cwd, cwd);
    assert.deepEqual(plan.artifacts, [
      { path: path.join(cwd, "annual report.txt.pdf"), kind: "pdf" },
      { path: path.join(directory, "summary.json"), kind: "json" },
    ]);
    assert.deepEqual(plan.outputLocks, [
      path.join(cwd, "cache.db"),
      { path: path.join(directory, "source", "template"), mode: "shared" },
      { scope: "profile", mode: "exclusive" },
    ]);
    assert.equal(target.artifacts[0].path, "{FILE_ACTIVE_NAME}.pdf");
  });

  it("rejects invalid output declarations and empty path expansions", () => {
    for (const artifacts of [
      null,
      {},
      ["report.pdf"],
      [{ path: "" }],
      [{ path: "\0", kind: "pdf" }],
    ]) {
      assert.throws(
        () => normalizeTarget({ cmd: "node", artifacts }, directory, "tasks.json"),
        (error) => error instanceof TypeError && /tasks\.json: artifacts/.test(error.message),
      );
    }
    for (const outputLocks of [
      null,
      "report.pdf",
      [false],
      [{ path: " " }],
      [{ path: "report.pdf", mode: "invalid" }],
      [{ scope: "directory" }],
      [{ scope: "profile", path: "report.pdf" }],
    ]) {
      assert.throws(
        () => normalizeTarget({ cmd: "node", outputLocks }, directory, "tasks.json"),
        (error) => error instanceof TypeError && /tasks\.json: outputLocks/.test(error.message),
      );
    }
    const target = normalizeTarget(
      { cmd: "node", outputLocks: ["{FILE_ACTIVE}"] },
      directory,
      "tasks.json",
    );
    assert.throws(
      () => expandTarget(target, {}),
      (error) => error instanceof TypeError && /tasks\.json: outputLocks\[0\]/.test(error.message),
    );
  });

  it("defaults each task to file writes and preserves an explicit content observation mode", () => {
    const targets = targetsFromDocument(
      [
        { cmd: "node" },
        { cmd: "node", observationMode: "write" },
        { cmd: "node", observationMode: "content" },
      ],
      directory,
      "tasks.json",
    );
    assert.deepEqual(
      targets.map((target) => target.observationMode),
      ["write", "write", "content"],
    );
  });

  it("rejects invalid task observation modes with the configuration source", () => {
    for (const observationMode of [null, false, "", "changed", "WRITE"])
      assert.throws(
        () => normalizeTarget({ cmd: "node", observationMode }, directory, "tasks.json"),
        (error) =>
          error instanceof TypeError &&
          /tasks\.json: observationMode must be 'write' or 'content'/.test(error.message),
      );
  });

  it("expands project, editor, selection, and cursor variables", () => {
    const target = normalizeTarget(
      {
        name: "Expand",
        cmd: "run-{ROW}",
        args: ["{PROJECT_PATH}", "{FILE_ACTIVE_NAME}", "{SELECTION}", "{COLUMN}"],
        env: { ROOT: "{FILE_ACTIVE_PATH}" },
      },
      directory,
      "provider",
    );
    const editorPath = path.join(directory, "src", "main.js");
    const editor = {
      getPath: () => editorPath,
      getSelectedText: () => "selected",
      getCursorBufferPosition: () => ({ row: 2, column: 4 }),
    };

    const expanded = expandTarget(target, { projectPath: directory, editor });

    assert.equal(expanded.cmd, "run-3");
    assert.deepEqual(expanded.args, [directory, "main.js", "selected", "5"]);
    assert.equal(expanded.env.ROOT, path.dirname(editorPath));
  });

  it("does not read an unrelated selection when the target does not use it", (t) => {
    const editor = {
      getPath: () => null,
      getCursorBufferPosition: () => null,
      getSelectedText: t.mock.fn(() => {
        throw new Error("unbounded selection read");
      }),
    };
    const target = normalizeTarget({ cmd: "node", args: ["--test"] }, directory, "provider");
    assert.deepEqual(expandTarget(target, { projectPath: directory, editor }).args, ["--test"]);
    assert.equal(editor.getSelectedText.mock.callCount(), 0);
  });

  it("reads a requested selection once across command, args, cwd and environment", (t) => {
    const editor = {
      getPath: () => null,
      getCursorBufferPosition: () => null,
      getSelectedText: t.mock.fn(() => "chosen"),
    };
    const target = normalizeTarget(
      {
        cmd: "{SELECTION}",
        args: ["{SELECTION}", "{SELECTION}"],
        cwd: "{SELECTION}",
        env: { VALUE: "{SELECTION}" },
      },
      directory,
      "provider",
    );
    const expanded = expandTarget(target, { projectPath: directory, editor });
    assert.equal(expanded.cmd, "chosen");
    assert.deepEqual(expanded.args, ["chosen", "chosen"]);
    assert.equal(expanded.cwd, path.resolve(directory, "chosen"));
    assert.equal(expanded.env.VALUE, "chosen");
    assert.equal(editor.getSelectedText.mock.callCount(), 1);
  });

  it("rejects an explicitly requested oversized UTF-16 selection before materialization", (t) => {
    const limit = require("node:buffer").constants.MAX_STRING_LENGTH;
    const editor = {
      getPath: () => null,
      getCursorBufferPosition: () => null,
      getSelectedBufferRange: () => ({ start: { offset: 7 }, end: { offset: 7 + limit + 1 } }),
      getBuffer: () => ({ characterIndexForPosition: (point) => point.offset }),
      getSelectedText: t.mock.fn(() => {
        throw new Error("unbounded selection read");
      }),
    };
    const target = normalizeTarget({ cmd: "node", args: ["{SELECTION}"] }, directory, "provider");
    let failure;
    try {
      expandTarget(target, { projectPath: directory, editor });
    } catch (error) {
      failure = error;
    }
    assert.equal(failure instanceof RangeError, true);
    assert.equal(failure.code, "ERR_BUILD_SELECTION_TOO_LARGE");
    assert.equal(failure.length, limit + 1);
    assert.equal(editor.getSelectedText.mock.callCount(), 0);
  });
});
