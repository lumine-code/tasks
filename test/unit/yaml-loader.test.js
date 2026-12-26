const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const YamlLoader = require("../../lib/yaml-loader");

describe("build YAML parser loading", () => {
  it("shares concurrent native imports and preserves CommonJS parser identity", async (t) => {
    const loader = new YamlLoader();
    const imported = t.mock.method(loader, "importParser");
    const first = loader.load();
    const second = loader.load();
    assert.equal(first, second);
    const parser = await first;
    assert.equal(parser, require("yaml"));
    assert.deepEqual(parser.parse("cmd: node\n"), { cmd: "node" });
    assert.equal(imported.mock.callCount(), 1);
    assert.equal(await loader.load(), parser);
  });

  it("retries a failed import without retaining the rejected promise", async (t) => {
    const loader = new YamlLoader();
    const nativeImport = loader.importParser.bind(loader);
    const failure = new Error("temporary parser failure");
    const imported = t.mock.method(
      loader,
      "importParser",
      ((value) => () => {
        return value;
      })(Promise.reject(failure)),
    );
    const first = loader.load();
    const second = loader.load();
    await assert.rejects(
      first,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    await assert.rejects(
      second,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
    imported.mock.mockImplementation(nativeImport);
    assert.deepEqual((await loader.load()).parse("cmd: node\n"), { cmd: "node" });
    assert.equal(imported.mock.callCount(), 2);
  });
});
