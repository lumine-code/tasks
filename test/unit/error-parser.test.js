const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { parseErrors, patternsFor, toLinterMessages } = require("../../lib/error-parser");

describe("build error parser", () => {
  it("extracts named file positions, severity, and messages", () => {
    const output = "src/main.js:12:7: warning: Unexpected value";
    const errors = parseErrors(
      output,
      "(?<file>[^:]+):(?<line>\\d+):(?<column>\\d+): (?<severity>\\w+): (?<message>.+)",
      process.cwd(),
    );

    assert.equal(errors.length, 1);
    assert.equal(errors[0].file, path.resolve("src/main.js"));
    assert.equal(errors[0].line, 12);
    assert.equal(errors[0].column, 7);
    assert.equal(errors[0].severity, "warning");
    assert.equal(errors[0].message, "Unexpected value");
  });

  it("converts matches into current linter registry messages", () => {
    const [message] = toLinterMessages([
      {
        file: path.resolve("file.js"),
        line: 2,
        column: 3,
        endLine: 2,
        endColumn: 5,
        message: "Failure",
        severity: "error",
      },
    ]);

    assert.deepEqual(message.location.position, [
      [1, 2],
      [1, 4],
    ]);
    assert.equal(message.excerpt, "Failure");
  });

  it("rejects error patterns without a pattern string", () => {
    assert.throws(
      () => patternsFor({ severity: "warning" }),
      (error) => error instanceof Error && /pattern/u.test(error.message),
    );
  });
});
