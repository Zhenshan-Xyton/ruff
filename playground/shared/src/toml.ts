import init, { completionContext, parse } from "toml_wasm";
import {
  getLanguageService,
  type JSONSchema,
} from "vscode-json-languageservice";
import { TextDocument } from "vscode-languageserver-textdocument";
import { DiagnosticSeverity } from "vscode-languageserver-types";

const service = getLanguageService({});

export async function configure(schema: JSONSchema) {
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
  return { doc, ast: service.parseJSONDocument(doc) };
}

export async function validate(text: string) {
  const { json, spans, errors } = parse(text);
  const { doc, ast } = jsonDocument(json);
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
  const { doc, ast } = jsonDocument(jsonPrefix);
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
    const matches = await service.getMatchingSchemas(doc, ast);
    const properties = matches.find(
      (m) => m.node === node && m.schema.properties,
    )?.schema.properties;
    const configured = new Set(existing);
    for (const [label, schema] of Object.entries(properties ?? {})) {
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
