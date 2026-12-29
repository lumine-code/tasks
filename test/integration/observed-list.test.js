const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Emitter, CompositeDisposable } = require("lumine");

describe("Tasks observed document list", () => {
  let directory, manager, events, entries, list, subscriptions, ObservedList;

  beforeEach((t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    ObservedList = require("../../lib/observed-list");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-observed-list-"));
    lumine.project.setPaths([directory]);
    events = new Emitter();
    entries = [];
    subscriptions = new CompositeDisposable(events);
    manager = {
      providers: new Map([
        ["latex-tools", { provider: { name: "LaTeX" } }],
        ["typst-tools", { provider: { name: "Typst" } }],
      ]),
      getObserved: () => entries.slice(),
      onDidChangeObserved: (callback) => events.on("observed", callback),
      onDidChangeProviders: (callback) => events.on("providers", callback),
      setObserved: t.mock.fn((entry, enabled) => {
        const index = entries.findIndex(
          (value) => value.providerId === entry.providerId && value.filePath === entry.filePath,
        );
        if (enabled || index < 0) return false;
        entries.splice(index, 1);
        events.emit("observed", { ...entry, enabled: false });
        return true;
      }),
      clearObserved: () => {
        for (const entry of entries.slice()) manager.setObserved(entry, false);
      },
    };
    subscriptions.add(
      lumine.commands.add("lumine-workspace", "tasks:clear-observed", () =>
        manager.clearObserved(),
      ),
    );
  });

  afterEach(async () => {
    await list?.destroy();
    subscriptions.dispose();
    const relative = path.relative(path.resolve(os.tmpdir()), path.resolve(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error("Unsafe observed-list fixture cleanup");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function source(name, providerId = "latex-tools") {
    const filePath = path.join(directory, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "A real observed source.\n");
    const entry = { providerId, filePath };
    entries.push(entry);
    return entry;
  }

  it("sorts observed paths separately for each provider and skips stale loads", async () => {
    const first = source("a.tex");
    source("b.typ", "typst-tools");
    const second = source("z.tex");
    source("c.typ", "typst-tools");
    const pending = Promise.withResolvers();
    const sorting = {
      current: {
        sortProjectPaths: async (items, { getPath }) => {
          assert.equal(items[0].providerId, items[1].providerId);
          assert.equal(getPath(items[0]), items[0].filePath);
          if (items[0].providerId === "latex-tools") await pending.promise;
          return items.toReversed();
        },
      },
    };
    list = new ObservedList(manager, sorting);
    const stale = list.update();
    entries = [first, second];
    sorting.current = { sortProjectPaths: async (items) => items.toReversed() };
    await list.update();
    pending.resolve();
    await stale;
    assert.deepEqual(
      list.selectList.getItems().map((row) => row.filePath),
      [second.filePath, first.filePath],
    );
  });

  it("renders and searches mixed providers using project-relative source paths", async () => {
    source("documents/report.tex");
    source("documents/report.typ", "typst-tools");
    list = new ObservedList(manager);
    await list.update();
    const rows = list.selectList.getItems();
    assert.deepEqual(
      rows.map((item) => item.providerName),
      ["LaTeX", "Typst"],
    );
    assert.equal(rows[0].displayPath, path.join("documents", "report.tex"));
    const element = list.selectList.getElement();
    assert.ok(element.textContent.includes("LaTeX"));
    assert.ok(element.textContent.includes("Typst"));

    await list.selectList.setQuery("typst");

    assert.equal(list.selectList.getMatchCount(), 1);
    assert.equal(list.selectList.getSelectedItem().providerId, "typst-tools");
  });

  it("gives the same source separate stable identities for different providers", async () => {
    const first = source("shared.tex");
    entries.push({ ...first, providerId: "typst-tools" });
    list = new ObservedList(manager);
    await list.update();
    const rows = list.selectList.getItems();
    assert.equal(rows.length, 2);
    assert.notEqual(list.selectList.getItemId(rows[0]), list.selectList.getItemId(rows[1]));
  });

  it("opens the selected source through its owning editor pane", async (t) => {
    const entry = source("report.tex");
    list = new ObservedList(manager);
    await list.show();
    const pane = list.window.getEditorContainer().getActivePane();
    const open = t.mock.method(lumine.workspace, "open", async () => null);

    await list.selectList.runAction("tasks:open-observed-file");

    assert.equal(open.mock.callCount(), 1);
    const [filePath, options] = open.mock.calls.at(-1).arguments;
    assert.equal(filePath, entry.filePath);
    assert.equal(options.pane, pane);
    assert.equal(options.searchAllPanes, true);
  });

  it("keeps the list open and selects the adjacent row after removing a document", async () => {
    source("a.tex");
    const middle = source("b.tex");
    const last = source("c.tex");
    list = new ObservedList(manager);
    await list.show();
    await list.selectList.selectIndex(1);

    await list.selectList.runAction("tasks:unobserve-selected-file");

    const [removed, enabled] = manager.setObserved.mock.calls.at(-1).arguments;
    assert.equal(removed.providerId, middle.providerId);
    assert.equal(removed.filePath, middle.filePath);
    assert.equal(enabled, false);
    assert.equal(list.selectListHost.isVisible(), true);
    assert.equal(list.selectList.getSelectedItem().filePath, last.filePath);
    await list.selectList.runAction("tasks:unobserve-selected-file");
    await list.selectList.runAction("tasks:unobserve-selected-file");
    assert.equal(list.selectList.getItemCount(), 0);
    assert.equal(list.selectListHost.isVisible(), true);
  });

  it("preserves a surviving selection and query when observations change", async () => {
    source("a.tex");
    const selected = source("b.tex");
    list = new ObservedList(manager);
    await list.show();
    await list.selectList.setQuery(".tex");
    await list.selectList.selectIndex(1);
    source("c.tex");
    events.emit("observed", { enabled: true });
    await list.pendingUpdate;
    assert.equal(list.selectList.getSelectedItem().filePath, selected.filePath);
    assert.equal(list.selectList.getQuery(), ".tex");
  });

  it("refreshes mixed-provider entries when one provider disappears", async () => {
    source("latex.tex");
    const remaining = source("typst.typ", "typst-tools");
    list = new ObservedList(manager);
    await list.show();
    manager.providers.delete("latex-tools");
    entries = entries.filter((entry) => entry.providerId !== "latex-tools");
    events.emit("providers", { providerId: "latex-tools" });
    await list.pendingUpdate;
    assert.equal(list.selectList.getItemCount(), 1);
    assert.equal(list.selectList.getItems()[0].filePath, remaining.filePath);
    assert.equal(list.selectList.getItems()[0].providerName, "Typst");
    assert.equal(list.selectList.getSelectedItem().providerId, "typst-tools");
  });

  it("uses the workspace clear action and leaves an empty observed-document list", async () => {
    source("latex.tex");
    source("typst.typ", "typst-tools");
    list = new ObservedList(manager);
    await list.show();
    assert.ok(
      list.selectList
        .getAvailableActions()
        .map((action) => action.command)
        .includes("tasks:clear-observed"),
    );

    await list.selectList.runAction("tasks:clear-observed");
    await list.pendingUpdate;

    assert.equal(entries.length, 0);
    assert.equal(list.selectList.getItemCount(), 0);
    assert.equal(list.selectListHost.isVisible(), true);
    assert.ok(
      !list.selectList
        .getAvailableActions()
        .map((action) => action.command)
        .includes("tasks:clear-observed"),
    );
  });

  it("releases observers and ignores retained list operations after destruction", async (t) => {
    source("report.tex");
    list = new ObservedList(manager);
    await list.update();
    await list.destroy();
    const update = t.mock.method(list, "update");
    events.emit("observed", { enabled: false });
    events.emit("providers", { providerId: "latex-tools" });
    const open = t.mock.method(lumine.workspace, "open", () => {});
    list.openObservedFile(entries[0]);
    list.unobserveSelectedFile(entries[0]);
    assert.equal(update.mock.callCount(), 0);
    assert.equal(open.mock.callCount(), 0);
    assert.equal(manager.setObserved.mock.callCount(), 0);
  });

  it("owns a pending refresh rejection when the list is destroyed", async (t) => {
    source("report.tex");
    list = new ObservedList(manager);
    await list.update();
    const pending = Promise.withResolvers();
    t.mock.method(list.selectList, "setItems", globalThis.mockResult.value(pending.promise));
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const updating = list.update();
    await list.destroy();
    pending.reject(new DOMException("The list closed", "AbortError"));
    await assert.doesNotReject(updating);
    assert.equal(notify.mock.callCount(), 0);
  });

  it("ignores an obsolete refresh failure after the query changes", async (t) => {
    source("report.tex");
    list = new ObservedList(manager);
    await list.update();
    const pending = Promise.withResolvers();
    t.mock.method(list.selectList, "setItems", globalThis.mockResult.value(pending.promise));
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    const updating = list.update();
    await list.selectList.setQuery("report");
    pending.reject(new Error("The previous snapshot was superseded"));
    await assert.doesNotReject(updating);
    assert.equal(notify.mock.callCount(), 0);
  });

  it("reports a current refresh failure once through the package error channel", async (t) => {
    source("report.tex");
    list = new ObservedList(manager);
    await list.update();
    const failure = new Error("The observation snapshot could not be rendered");
    t.mock.method(
      list.selectList,
      "setItems",
      (
        (error) => () =>
          Promise.reject(error)
      )(failure),
    );
    const notify = t.mock.method(lumine.notifications, "addError", () => {});
    events.emit("observed", { enabled: true });
    await assert.doesNotReject(list.pendingUpdate);
    assert.deepEqual(globalThis.callArgs(notify), [
      [
        "Unable to refresh observed documents.",
        {
          detail: failure.message,
        },
      ],
    ]);
  });
});
