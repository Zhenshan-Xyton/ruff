import { type Remote, wrap } from "comlink";
import {
  type CancellationToken,
  editor,
  languages,
  MarkerSeverity,
  Range,
} from "monaco-editor";
import { useEffect, useState } from "react";
import type { Span } from "toml_wasm";
import type { JSONSchema } from "vscode-json-languageservice";
import type { TomlWorker } from "./toml.worker";
import Worker from "./toml.worker?worker";

// Monaco is configured once per playground. Defer the worker and WASM download
// until a TOML model is opened or settings need converting.
let worker: Promise<Remote<TomlWorker>> | undefined;
let schema: JSONSchema;

export function configureToml(settingsSchema: JSONSchema) {
  schema = settingsSchema;
}

async function getWorker() {
  if (!worker) {
    const instance = new Worker();
    const client = wrap<TomlWorker>(instance);
    worker = new Promise<Remote<TomlWorker>>((resolve, reject) => {
      // A worker whose script failed to load can't reply to Comlink.
      instance.addEventListener("error", reject, { once: true });
      client.configure(schema).then(() => resolve(client), reject);
    }).catch((error) => {
      instance.terminate();
      worker = undefined;
      throw new Error(
        "Failed to load TOML support. Edit the settings to retry.",
        {
          cause: error,
        },
      );
    });
  }
  return worker;
}

export async function parseToml(text: string, tool?: string) {
  return (await getWorker()).parseSettings(text, tool);
}

export async function stringifyToml(settings: unknown) {
  return (await getWorker()).stringify(settings);
}

function toRange(model: editor.ITextModel, { start, end }: Span) {
  return Range.fromPositions(
    model.getPositionAt(start),
    model.getPositionAt(end),
  );
}

interface Result {
  model: editor.ITextModel;
  markers: editor.IMarkerData[];
  error: string | null;
}

// Check once on open and then after a pause in typing.
export function validateOnChange(
  model: editor.ITextModel,
  validate: () => void,
) {
  validate();
  let timer: ReturnType<typeof setTimeout>;
  const changed = model.onDidChangeContent(() => {
    clearTimeout(timer);
    timer = setTimeout(validate, 100);
  });
  return () => {
    clearTimeout(timer);
    changed.dispose();
  };
}

export function useTomlEditor(
  model: editor.ITextModel | null,
  checkSettings?: () => void,
) {
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (!model) return;
    let disposed = false;
    const isCurrent = (version: number) =>
      !disposed && !model.isDisposed() && model.getVersionId() === version;

    async function request<T>(
      current: editor.ITextModel,
      token: CancellationToken,
      query: (worker: Remote<TomlWorker>) => Promise<T>,
    ) {
      if (current !== model) return;
      const version = current.getVersionId();
      const cancelled = () =>
        token.isCancellationRequested || !isCurrent(version);
      // Validation reports startup errors. Retry on the next request.
      const service = await getWorker().catch(() => null);
      if (!service || cancelled()) return;
      const response = await query(service);
      if (!cancelled()) return response;
    }

    const hover = languages.registerHoverProvider("toml", {
      async provideHover(current, position, token) {
        const result = await request(current, token, (service) =>
          service.hover(current.getValue(), current.getOffsetAt(position)),
        );
        if (!result) return;
        return {
          range: toRange(current, result.range),
          contents: [{ value: result.documentation }],
        };
      },
    });

    const completions = languages.registerCompletionItemProvider("toml", {
      triggerCharacters: ["[", ".", "=", '"', "'", " "],
      async provideCompletionItems(current, position, _context, token) {
        const result = await request(current, token, (service) =>
          service.complete(current.getValue(), current.getOffsetAt(position)),
        );
        if (!result) return;

        const range = toRange(model, result.range);
        const kind = result.isValue
          ? languages.CompletionItemKind.Value
          : languages.CompletionItemKind.Property;
        return {
          suggestions: result.items.map(({ deprecated, ...item }) => ({
            ...item,
            tags: deprecated
              ? [languages.CompletionItemTag.Deprecated]
              : undefined,
            sortText: deprecated ? `~${item.label}` : item.label,
            filterText: item.insertText,
            range,
            kind,
          })),
        };
      },
    });

    const validate = async () => {
      const version = model.getVersionId();
      try {
        const service = await getWorker();
        if (!isCurrent(version)) return;
        const problems = await service.validate(model.getValue());
        if (!isCurrent(version)) return;
        if (problems.every((problem) => problem.warning)) checkSettings?.();
        const markers = problems.map(({ message, range, warning }) => ({
          ...toRange(model, range),
          severity: warning ? MarkerSeverity.Warning : MarkerSeverity.Error,
          message,
        }));
        editor.setModelMarkers(model, "toml", markers);
        setResult({ model, markers, error: null });
      } catch (error) {
        if (!isCurrent(version)) return;
        editor.setModelMarkers(model, "toml", []);
        setResult({ model, markers: [], error: String(error) });
      }
    };
    const stopValidation = validateOnChange(model, validate);
    return () => {
      disposed = true;
      stopValidation();
      hover.dispose();
      completions.dispose();
      if (!model.isDisposed()) editor.setModelMarkers(model, "toml", []);
    };
  }, [model, checkSettings]);

  // Keep the panel in sync with Monaco's markers while the next validation is pending.
  return result?.model === model ? result : null;
}
