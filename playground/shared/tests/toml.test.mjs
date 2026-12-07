import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after, before, describe } from "node:test";
import { initSync } from "toml_wasm";
import schema from "../../../ty.schema.json" with { type: "json" };
import { DEFAULT_SETTINGS, RUFF_SCHEMA } from "../../ruff/src/constants.ts";
import {
  complete,
  configure,
  hover,
  stringify,
  parseSettings,
  validate,
} from "../src/toml.ts";

// Node can't fetch a file: URL. Use the same wasm-pack output as the worker.
initSync({
  module: readFileSync(
    new URL("../toml_wasm/toml_wasm_bg.wasm", import.meta.url),
  ),
});
await configure(schema);

async function accept(sample, label) {
  const text = sample.replace("|", "");
  const result = await complete(text, sample.indexOf("|"));
  const item = result?.items.find((item) => item.label === label);
  assert.ok(item, `Missing ${label} in ${sample}`);
  const { start, end } = result.range;
  return text.slice(0, start) + item.insertText + text.slice(end);
}

async function markedText(text) {
  return (await validate(text)).map(({ range }) =>
    text.slice(range.start, range.end),
  );
}

test("a missing value doesn't prevent completion or validation in the next table", async () => {
  const prefix = "[environment]\npython-version =\n[rules]\n";
  assert.equal(
    await accept(prefix + "invalid-arg|", "invalid-argument-type"),
    prefix + "invalid-argument-type",
  );
  assert.deepEqual(await markedText(prefix + 'invalid-argument-type = "wat"'), [
    "=",
    '"wat"',
  ]);
  const fixed = await accept(prefix + 'invalid-argument-type = "w|"', '"warn"');
  assert.deepEqual(await markedText(fixed), ["="]);
  assert.deepEqual(
    await markedText(fixed.replace("version =", 'version = "3.14"')),
    [],
  );
});

test("completion edits only the relevant TOML token", async () => {
  assert.equal(await accept("[env|]", "environment"), "[environment]");
  for (const header of ["[[|", "[[over|", "[[over|]", "[[over|]]"]) {
    assert.equal(await accept(header, "overrides"), "[[overrides]]");
  }

  const version = "environment.python-version =";
  for (const value of [" '3.1|'", " |'3.12'", "| '3.12'"]) {
    const text = await accept(`${version}${value} # keep`, '"3.14"');
    assert.equal(text, `${version} '3.14' # keep`);
  }

  const boolean = "[analysis]\nstrict-equality-semantics = ";
  assert.equal(await accept(boolean + "f|", "false"), boolean + "false");
});

test("hover describes the rule on the key and the severity on the value", async () => {
  const text =
    '# 🐍\r\n[[overrides]]\r\n[overrides.rules]\r\n"invalid-argument-type" = "warn"';
  const key = await hover(text, text.indexOf("argument"));
  assert.equal(
    text.slice(key.range.start, key.range.end),
    '"invalid-argument-type"',
  );
  assert.equal(
    key.documentation,
    schema.definitions.Rules.properties["invalid-argument-type"].description,
  );

  const value = await hover(text, text.indexOf("warn"));
  assert.equal(text.slice(value.range.start, value.range.end), '"warn"');
  assert.match(value.documentation, /warning severity/);
});

test("hover on an invalid version doesn't describe the first valid version", async () => {
  const text = 'environment.python-version = "3.99"';
  const result = await hover(text, text.indexOf("3.99"));
  assert.equal(
    result.documentation,
    schema.definitions.SupportedPythonVersion.description,
  );
});

test("hover skips whitespace and comments inside a table", async () => {
  const text = 'environment = {\n  # target\n  python-version = "3.14",\n}';
  assert.equal(await hover(text, text.indexOf("target")), null);
  assert.equal(await hover(text, text.indexOf(" = ")), null);
  assert.equal(
    (await hover(text, text.indexOf("python-version"))).documentation,
    schema.definitions.EnvironmentOptions.properties["python-version"]
      .description,
  );
});

test("keys can be dotted, quoted or inside an inline table", async () => {
  for (const prefix of [
    "environment.",
    '# 🐍\r\n["env\\u0069ronment"]\r\n',
    'environment = { python = "bin", ',
  ]) {
    const text = await accept(prefix + "python-v|", "python-version");
    assert.equal(text, prefix + "python-version");
  }

  const rule = "invalid-argument-type";
  for (const key of ["'invalid-arg|'", '"invalid-=ar|g"']) {
    const quote = key[0];
    const text = await accept(`[rules]\n${key} = "warn"`, rule);
    assert.equal(text, `[rules]\n${quote}${rule}${quote} = "warn"`);
  }
});

test("completion and validation support TOML 1.1 multiline inline tables", async () => {
  const prefix = 'environment = {\n  python-platform = "linux", # target\n  ';
  const key = await accept(prefix + "|", "python-version");
  const fixed = await accept(key + ' = "3.1|",\n}', '"3.14"');
  assert.equal(fixed, prefix + 'python-version = "3.14",\n}');
  assert.deepEqual(await validate(fixed), []);
  assert.equal(parseSettings(fixed).environment["python-version"], "3.14");
});

test("unfinished keys don't hide later settings from completion", async () => {
  const prefix = "[rules]\ninvalid-a";
  const text = prefix + '\ninvalid-argument-type = "warn"';
  const { items } = await complete(text, prefix.length);
  assert.ok(items.some(({ label }) => label === "invalid-assignment"));
  assert.ok(!items.some(({ label }) => label === "invalid-argument-type"));
});

test("completion respects token boundaries and skips comments", async () => {
  const line = '[rules]\r\nall = "wa|\r\n# keep';
  assert.equal(
    await accept(line, '"warn"'),
    '[rules]\r\nall = "warn"\r\n# keep',
  );
  const text = 'baseline = """\n[rules]\ninvalid-arg\n"""';
  assert.equal(await complete(text, text.indexOf('\n"""')), null);
  assert.equal(await complete("# comment", 9), null);
  assert.equal(await complete("rules = {}", "rules ".length), null);
});

test("array entries have separate sets of already configured keys", async () => {
  for (const sample of [
    '[[overrides]]\ninclude = ["*.py"]\n\n|[[overrides]]\nexclude = ["*.pyi"]\n|',
    'overrides = [{ include = ["*.py"], | }, { exclude = ["*.pyi"], | }]',
  ]) {
    const [first, between, rest] = sample.split("|");
    const text = first + between + rest;
    const labels = async (offset) =>
      (await complete(text, offset)).items
        .map((item) => item.label)
        .filter((key) => key === "include" || key === "exclude");
    assert.deepEqual(await labels(first.length), ["exclude"]);
    assert.deepEqual(await labels(first.length + between.length), ["include"]);
  }
});

test("table headers distinguish arrays of tables and resolve nested rules", async () => {
  assert.deepEqual(
    (await complete("[[", 2)).items.map(({ label }) => label),
    ["overrides"],
  );
  const prefix = "[[overrides]]\ninclude = ['*.py']\n";
  assert.equal(
    await accept(prefix + "[overrides.ru|]", "rules"),
    prefix + "[overrides.rules]",
  );
  assert.deepEqual(
    await markedText(prefix + '[overrides.rules]\nall = "bad"'),
    ['"bad"'],
  );
});

test("diagnostics retain their original UTF-16 ranges in arrays, inline tables and dotted keys", async () => {
  for (const [text, token] of [
    ['# 🐍\r\n[src]\r\ninclude = ["📦", false,]', "false"],
    ['environment = { python-version = "3.99" }', '"3.99"'],
    ['environment.pythn-version = "3.13"', "pythn-version"],
    ['[rules]\nall = "error"\nall = "ignore"', "all"],
  ]) {
    assert.deepEqual(await markedText(text), [token], text);
  }
});

test("TOML values with no JSON equivalent don't pass as optional settings", async () => {
  assert.deepEqual(
    await markedText("[analysis]\nstrict-equality-semantics = nan"),
    ["nan"],
  );
  assert.deepEqual(await markedText("[environment]\npython = 2025-12-31"), [
    "2025-12-31",
  ]);
});

test("legacy ZIP settings round-trip through the worker's TOML serializer", () => {
  const settings = {
    environment: { "python-version": "3.14" },
    overrides: [{ include: ["*.py"], rules: { all: "ignore" } }],
  };
  assert.deepEqual(parseSettings(stringify(settings)), settings);
});

test("legacy JSON nulls omit unset fields but never remove list entries", () => {
  const settings = {
    environment: { "python-version": null, "python-platform": "linux" },
    overrides: [{ include: ["*.py"], exclude: null }],
  };
  assert.deepEqual(parseSettings(stringify(settings)), {
    environment: { "python-platform": "linux" },
    overrides: [{ include: ["*.py"] }],
  });
  assert.throws(() => stringify({ src: { include: ["*.py", null] } }));
});

test("settings reject incomplete assignments and duplicate keys", () => {
  const text = 'line-length =\n[format]\nquote-style = "single"';
  assert.throws(() => parseSettings(text));
  assert.throws(() => parseSettings("line-length = 88\nline-length = 79"));
});

describe("ruff.toml", () => {
  before(() => configure(RUFF_SCHEMA));
  after(() => configure(schema));

  test("pasting pyproject.toml only converts values in tool.ruff", () => {
    const text =
      "[tool.release]\ndate = 2025-12-31\n[tool.ruff]\nline-length = 100";
    assert.deepEqual(parseSettings(text, "ruff"), { "line-length": 100 });
    assert.throws(() => parseSettings(text));
    assert.equal(parseSettings("line-length = 100", "ruff"), undefined);
    assert.throws(() =>
      parseSettings("[tool.ruff]\nline-length = 2025-12-31", "ruff"),
    );
    assert.throws(() =>
      parseSettings("[tool.ruff.lint]\nignore = [nan]", "ruff"),
    );
    assert.throws(() => parseSettings(text + "\n[project]\nname =", "ruff"));
  });

  test("the starter inherits Ruff's default selection", async () => {
    assert.deepEqual(await validate(DEFAULT_SETTINGS), []);
    const settings = parseSettings(DEFAULT_SETTINGS);
    assert.equal(settings.lint.select, undefined);
    assert.deepEqual(settings.lint["extend-select"], []);
  });

  test("complete rule selectors inside arrays and underline only the invalid selector", async () => {
    const prefix = '[lint]\nignore = [\n  "F401",\n  ';
    assert.equal(await accept(prefix + "|", '"B006"'), prefix + '"B006"');
    assert.equal(
      await accept('[lint]\nignore = ["F401", "B0|"]', '"B006"'),
      '[lint]\nignore = ["F401", "B006"]',
    );
    const text = '[lint]\nignore = ["F401", "ZZZ"]';
    const [problem] = await validate(text);
    assert.equal(text.slice(problem.range.start, problem.range.end), '"ZZZ"');
    assert.match(problem.message, /Unknown rule selector/);
  });

  test("array completions preserve existing elements and separators", async () => {
    const text = '[lint]\nselect = ["F"]';
    assert.equal(await complete(text, text.lastIndexOf("[")), null);
    assert.equal(await accept("[lint]\nselect = [|]", '"F"'), text);
    assert.equal(
      await accept('[lint]\nselect = [| "F"]', '"B"'),
      '[lint]\nselect = ["B", "F"]',
    );

    const sample = '[lint]\nselect = [\n  |\n  # keep\n  "F",\n]';
    const edited = await accept(sample, '"B"');
    assert.equal(edited, sample.replace("|", '"B",'));
    assert.deepEqual(parseSettings(edited).lint.select, ["B", "F"]);
  });

  test("hover describes a nested formatter option", async () => {
    const text = '[format]\nquote-style = "single"';
    const result = await hover(text, text.indexOf("style"));
    assert.equal(
      text.slice(result.range.start, result.range.end),
      "quote-style",
    );
    assert.match(result.documentation, /preferred quote character/);
  });

  test("complete nested tables and formatter options", async () => {
    assert.equal(await accept("[lint.is|]", "isort"), "[lint.isort]");
    const text = '[format]\nquote-style = "other"';
    assert.deepEqual(await markedText(text), ['"other"']);
    const fixed = await accept(text.replace("other", "s|"), '"single"');
    assert.deepEqual(await validate(fixed), []);
    assert.deepEqual(parseSettings(fixed), {
      format: { "quote-style": "single" },
    });
  });

  test("table suggestions include nullable objects", async () => {
    assert.equal(
      await accept("[lint.per|]", "per-file-ignores"),
      "[lint.per-file-ignores]",
    );
    assert.equal(
      await accept("[per|]", "per-file-target-version"),
      "[per-file-target-version]",
    );
  });

  test("deprecated settings stay available but are distinguished from errors", async () => {
    for (const [sample, key] of [
      ["", "select"],
      ["[", "isort"],
    ]) {
      const { items } = await complete(sample, sample.length);
      assert.equal(items.find((item) => item.label === key).deprecated, true);
      assert.ok(!items.find((item) => item.label === "lint").deprecated);
    }
    const text = 'select = ["F401"]';
    const [warning] = await validate(text);
    assert.equal(warning.warning, true);
    assert.equal(text.slice(warning.range.start, warning.range.end), "select");
    assert.deepEqual(await validate("[lint]\n" + text), []);
    const invalid = 'select = ["BADRULE"]';
    const problems = await validate(invalid);
    assert.deepEqual(
      problems.map(({ range, warning }) => [
        invalid.slice(range.start, range.end),
        warning,
      ]),
      [
        ["select", true],
        ['"BADRULE"', false],
      ],
    );
  });
});
