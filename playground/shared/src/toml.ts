import init, { completionContext, parse, type ParsedToml } from "toml_wasm";
import {
  type ASTNode,
  getLanguageService,
  type JSONSchema,
  type MatchingSchema,
} from "vscode-json-languageservice";
import { TextDocument } from "vscode-languageserver-textdocument";
import { DiagnosticSeverity } from "vscode-languageserver-types";

export { stringify } from "toml_wasm";

export function parseSettings(text: string, tool?: string) {
  const { json, errors, unsupported } = load(text);
  // A partial document is useful for editing, but must never be applied as settings.
  if (errors.length) throw new Error(errors[0].message);
  const root = JSON.parse(json);
  const settings = tool ? root.tool?.[tool] : root;
  // Other tools in a pasted pyproject.toml may use dates or non-finite numbers.
  // TOML has no null, so every null in a valid document is an unsupported value.
  if (unsupported.length && settings !== undefined && containsNull(settings)) {
    throw new Error(
      tool
        ? `Unsupported TOML value in [tool.${tool}]`
        : unsupported[0].message,
    );
  }
  return settings;
}

function containsNull(value: unknown): boolean {
  return (
    value == null ||
    (typeof value === "object" && Object.values(value).some(containsNull))
  );
}

const service = getLanguageService({});

export async function configure(schema: JSONSchema) {
  cached = undefined;
  service.configure({
    schemas: [
      {
        uri: "inmemory://playground/settings.schema.json",
        fileMatch: ["settings.json"],
        schema,
      },
    ],
  });
  await init();
}

function jsonDocument(json: string) {
  const doc = TextDocument.create("inmemory:///settings.json", "json", 1, json);
  const ast = service.parseJSONDocument(doc);
  let matches: PromiseLike<MatchingSchema[]> | undefined;
  async function schemaFor(
    node: ASTNode | undefined,
    field: "properties" | "description",
  ) {
    matches ??= service.getMatchingSchemas(doc, ast);
    // For an invalid value the service can return every branch of a oneOf.
    return (await matches).find(
      (m) =>
        m.node === node &&
        m.schema[field] &&
        (m.schema.const === undefined || m.schema.const === node.value),
    )?.schema;
  }
  return { doc, ast, schemaFor };
}

// Share the latest parse across settings updates, validation and hovers.
// Reading settings alone doesn't require the JSON language service.
let cached:
  | (ParsedToml & { text: string; document: ReturnType<typeof jsonDocument> })
  | undefined;

function load(text: string) {
  if (cached?.text !== text) {
    const parsed = parse(text);
    let document: ReturnType<typeof jsonDocument> | undefined;
    cached = {
      text,
      ...parsed,
      get document() {
        return (document ??= jsonDocument(parsed.json));
      },
    };
  }
  return cached;
}

export async function hover(text: string, offset: number) {
  const parsed = load(text);
  // Container spans can cover comments and whitespace between entries.
  const target = parsed.spans.find(
    ([i, { start, end }]) =>
      start <= offset &&
      offset < end &&
      parsed.json[i] !== "{" &&
      parsed.json[i] !== "[",
  );
  if (!target) return null;
  const [index, range] = target;
  const { ast, schemaFor } = parsed.document;
  let node = ast.getNodeFromOffset(index);
  // On a key, prefer the setting's description over the selected enum value.
  if (node?.parent?.type === "property" && node.parent.keyNode === node) {
    const table = await schemaFor(node.parent.parent, "properties");
    const setting = table?.properties?.[node.value];
    if (typeof setting === "object" && setting.description) {
      return { range, documentation: setting.description };
    }
    node = node.parent.valueNode;
  }
  const schema = await schemaFor(node, "description");
  if (!schema) return null;
  const documentation = [schema.title, schema.description]
    .filter(Boolean)
    .join("\n\n");
  return { range, documentation };
}

export async function validate(text: string) {
  const {
    spans,
    errors: syntaxErrors,
    unsupported,
    document: { doc, ast },
  } = load(text);
  const errors = [...syntaxErrors, ...unsupported];
  const problems = errors.map(({ message, range }) => {
    // A missing value has an empty span after the '='. Underline the
    // preceding token instead of the first word on the following line.
    if (range.start === range.end) {
      const end = text.slice(0, range.start).trimEnd().length;
      range = { start: Math.max(0, end - 1), end };
    }
    return { message, range, warning: false };
  });

  // Invalid settings prevent the tool from applying the configuration.
  // The JSON service still reports deprecated settings as warnings.
  const diagnostics = await service.doValidation(doc, ast, {
    schemaValidation: "error",
  });
  if (!diagnostics.length) return problems;

  const sourceRanges = new Map(spans);
  for (const { severity, message, range: jsonRange } of diagnostics) {
    const range = sourceRanges.get(doc.offsetAt(jsonRange.start));
    if (!range || range.start === range.end) continue;
    // Don't report a second error for values synthesized by the recovering parser.
    const hasSyntaxError = errors.some(
      ({ range: error }) =>
        error.start >= range.start && error.start <= range.end,
    );
    if (hasSyntaxError) continue;
    problems.push({
      range,
      message: typeof message === "string" ? message : message.value,
      warning: severity === DiagnosticSeverity.Warning,
    });
  }
  return problems;
}

function isTable(schema: JSONSchema | boolean, array: boolean): boolean {
  if (typeof schema === "boolean") return false;
  if (schema.anyOf) return schema.anyOf.some((s) => isTable(s, array));
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (!array) return types.includes("object");
  return (
    types.includes("array") &&
    schema.items != null &&
    !Array.isArray(schema.items) &&
    isTable(schema.items, false)
  );
}

export async function complete(text: string, offset: number) {
  const context = completionContext(text, offset);
  if (!context) return null;

  const { jsonPrefix, kind, suffix, range: token, existing } = context;
  const { doc, ast, schemaFor } = jsonDocument(jsonPrefix);
  const range = { start: Math.min(offset, token.start), end: token.end };
  const gap = text.slice(range.start, token.start);
  const first = text[token.start];
  const quote = first === "'" || first === '"' ? first : "";
  const items = [];
  function suggestion(
    label: string,
    insertText: string,
    documentation?: string | { value: string },
    deprecated?: boolean,
  ) {
    const value =
      typeof documentation === "string" ? documentation : documentation?.value;
    return {
      label,
      insertText: gap + insertText + suffix,
      documentation: value ? { value } : undefined,
      deprecated,
    };
  }

  if (kind === "value") {
    const result = await service.doComplete(
      doc,
      doc.positionAt(jsonPrefix.length),
      ast,
    );
    for (const { label, documentation } of result?.items ?? []) {
      // JSON null and object snippets don't have a TOML spelling.
      if (!label.startsWith('"') && label !== "true" && label !== "false") {
        continue;
      }
      const value =
        quote === "'" && !label.includes("'")
          ? label.replaceAll('"', "'")
          : label;
      items.push(suggestion(label, value, documentation));
    }
  } else {
    const node = ast.getNodeFromOffset(jsonPrefix.length, true);
    const options = (await schemaFor(node, "properties"))?.properties;
    const configured = new Set(existing);
    for (const [label, schema] of Object.entries(options ?? {})) {
      if (kind !== "arrayTable" && configured.has(label)) continue;
      if (kind !== "key" && !isTable(schema, kind === "arrayTable")) continue;
      const property = typeof schema === "object" ? schema : undefined;
      items.push(
        suggestion(
          label,
          quote + label + quote,
          property?.description,
          property?.deprecated,
        ),
      );
    }
  }
  return { range, isValue: kind === "value", items };
}
