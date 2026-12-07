//! Resolve completions from TOML parser events. A bare key like `rules.inv`
//! can stop deserialization before the next assignment.

use std::borrow::Cow;
use std::ops::Range;

use serde::Serialize;
use toml_parser::Source;
use toml_parser::parser::EventKind::{
    ArrayClose, ArrayOpen, ArrayTableClose, ArrayTableOpen, Comment, InlineTableClose,
    InlineTableOpen, KeySep, KeyValSep, Newline, Scalar, SimpleKey, StdTableClose, StdTableOpen,
    ValueSep, Whitespace,
};
use toml_parser::parser::{Event, RecursionGuard, parse_document};

use crate::Offsets;

// Match toml::de::DeTable's limit for both nested containers and dotted keys.
const MAX_DEPTH: u32 = 80;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Key,
    Value,
    Table,
    ArrayTable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompletionContext {
    json_prefix: String,
    existing: Vec<String>,
    kind: Kind,
    range: Range<usize>,
    suffix: &'static str,
}

pub(super) fn context(text: &str, offset: usize) -> Option<CompletionContext> {
    let source = Source::new(text);
    let tokens = source.lex().into_vec();
    let mut events = Vec::with_capacity(tokens.len());
    parse_document(
        &tokens,
        &mut RecursionGuard::new(&mut events, MAX_DEPTH),
        &mut (),
    );
    // Recovery inserts empty closing delimiters for unfinished arrays and inline tables.
    events.retain(|e| match e.kind() {
        Whitespace => false,
        ArrayClose | InlineTableClose => !e.span().is_empty(),
        _ => true,
    });

    let offsets = Offsets::new(text);
    // A cursor just after a key or scalar still edits that token.
    let cursor = events
        .iter()
        .position(|e| {
            let end = offsets.get(e.span().end());
            end > offset || (end == offset && matches!(e.kind(), SimpleKey | Scalar))
        })
        .unwrap_or(events.len());
    let (before, after) = events.split_at(cursor);
    let mut target = Path::default();
    for &event in before {
        target.visit(source, event)?;
    }
    if target.keys.len() >= MAX_DEPTH as usize {
        return None;
    }
    let kind = target.kind(before)?;
    let mut range = offset..offset;
    let mut suffix = "";
    if let Some(event) = after.first() {
        let span = event.span();
        if target.in_array()
            && offset <= offsets.get(span.start())
            && let Some(next) = after
                .iter()
                .find(|e| !matches!(e.kind(), Comment | Newline))
            && matches!(next.kind(), Scalar | ArrayOpen | InlineTableOpen)
            && offset < offsets.get(next.span().start())
        {
            // Insert before a separate element, preserving the gap and any comments.
            suffix = ",";
        } else if matches!(event.kind(), SimpleKey | Scalar) {
            // Monaco edits stay on one line. An unfinished string can include the CR in CRLF.
            let token = source.get(event)?.as_str().trim_end_matches('\r');
            range = offsets.range(span.start()..span.start() + token.len());
            if offset > range.end || token.contains(['\r', '\n']) {
                return None;
            }
            suffix = match (kind, after.get(1).map(Event::kind)) {
                (_, Some(KeySep | StdTableClose | ArrayTableClose)) => "",
                (Kind::Table, _) => "]",
                // The parser emits ArrayTableClose only for a complete `]]`.
                (Kind::ArrayTable, _) if text[span.end()..].starts_with(']') => "]",
                (Kind::ArrayTable, _) => "]]",
                _ => "",
            };
        } else if offset > offsets.get(span.start())
            || matches!(event.kind(), ArrayOpen | InlineTableOpen)
        {
            // A scalar edit before an existing container would leave it in place.
            return None;
        }
    }
    let (json_prefix, existing) = target.table(source, &events, cursor, kind)?;
    Some(CompletionContext {
        json_prefix,
        existing,
        kind,
        range,
        suffix,
    })
}

/// The path of keys at a parser event. Commas and newlines return to the
/// innermost array or inline table, or to the last table header.
#[derive(Default)]
struct Path<'a> {
    keys: Vec<Cow<'a, str>>,
    parents: Vec<(usize, Kind)>,
}

impl<'a> Path<'a> {
    fn visit(&mut self, source: Source<'a>, event: Event) -> Option<()> {
        match event.kind() {
            StdTableOpen | ArrayTableOpen => {
                self.keys.clear();
                self.parents.clear();
            }
            SimpleKey => {
                let mut name = Cow::Borrowed("");
                source.get(event)?.decode_key(&mut name, &mut ());
                self.keys.push(name);
            }
            StdTableClose | ArrayTableClose | InlineTableOpen => {
                self.parents.push((self.keys.len(), Kind::Key));
            }
            ArrayOpen => self.parents.push((self.keys.len(), Kind::Value)),
            ArrayClose | InlineTableClose => {
                self.parents.pop();
            }
            Newline | ValueSep => self.keys.truncate(self.parents.last().map_or(0, |p| p.0)),
            _ => {}
        }
        Some(())
    }

    fn in_array(&self) -> bool {
        matches!(self.parents.last(), Some((_, Kind::Value)))
    }

    fn kind(&self, before: &[Event]) -> Option<Kind> {
        // In a dotted key, look back to the start of the key to distinguish
        // a table header like [lint.isort] from a setting like lint.select.
        let mut previous = before.iter().rev().map(Event::kind);
        let anchor = match previous.next() {
            // A newline alone doesn't separate array elements.
            Some(Newline) if self.in_array() => {
                previous.find(|kind| !matches!(kind, Comment | Newline))
            }
            Some(KeySep) => previous.find(|kind| !matches!(kind, SimpleKey | KeySep)),
            other => other,
        };
        match anchor {
            Some(StdTableOpen) => Some(Kind::Table),
            Some(ArrayTableOpen) => Some(Kind::ArrayTable),
            Some(KeyValSep | ArrayOpen) => Some(Kind::Value),
            Some(Newline | ValueSep) => Some(self.parents.last().map_or(Kind::Key, |p| p.1)),
            Some(InlineTableOpen) | None => Some(Kind::Key),
            _ => None,
        }
    }

    /// Collect keys in the cursor's table. Each `[[overrides]]` has its own
    /// keys but shares the schema prefix `{"overrides":[{`.
    fn table(
        &self,
        source: Source<'a>,
        events: &[Event],
        cursor: usize,
        kind: Kind,
    ) -> Option<(String, Vec<String>)> {
        let mut current = Self::default();
        let mut existing = Vec::new();
        let mut array_depths = Vec::new();
        for (i, &event) in events.iter().enumerate() {
            current.visit(source, event)?;
            let path = &current.keys;
            if event.kind() == SimpleKey
                && !matches!(kind, Kind::Value)
                && i != cursor
                && let Some([key]) = path.strip_prefix(self.keys.as_slice())
            {
                existing.push(key.to_string());
            }
            if matches!(event.kind(), ArrayTableClose | ArrayOpen | InlineTableOpen)
                && self.keys.starts_with(path)
            {
                // Stop at the next element of an array containing the cursor.
                if i > cursor {
                    break;
                }
                if event.kind() != InlineTableOpen {
                    array_depths.retain(|&depth| depth < path.len());
                    array_depths.push(path.len());
                }
                existing.clear();
            }
        }

        let mut json = String::new();
        for (i, key) in self.keys.iter().enumerate() {
            json.push('{');
            json.push_str(&serde_json::to_string(key).ok()?);
            json.push(':');
            if array_depths.contains(&(i + 1)) {
                json.push('[');
            }
        }
        if !matches!(kind, Kind::Value) {
            json.push('{');
        }
        Some((json, existing))
    }
}

#[cfg(test)]
mod tests {
    use super::context;

    #[test]
    fn incomplete_key_in_an_override() -> Result<(), &'static str> {
        let text = "[[overrides]]\n[overrides.rules]\nall = 'warn'\ninvalid-arg";
        let ctx = context(text, text.len()).ok_or("expected a key completion")?;
        assert_eq!(ctx.json_prefix, r#"{"overrides":[{"rules":{"#);
        assert_eq!(ctx.existing, ["all"]);
        assert_eq!(&text[ctx.range], "invalid-arg");
        Ok(())
    }

    #[test]
    fn array_boundaries() -> Result<(), &'static str> {
        let text = "select = [\n  'F'\n]";
        assert!(context(text, "select = ".len()).is_none());
        assert!(context(text, text.len() - 1).is_none());
        let start = "select = [".len();
        let ctx = context(text, start).ok_or("expected an array element")?;
        assert_eq!(ctx.json_prefix, r#"{"select":["#);
        assert_eq!(ctx.range, start..start);
        assert_eq!(ctx.suffix, ",");
        Ok(())
    }

    #[test]
    fn deeply_nested_dotted_key() {
        let text = "a.".repeat(1000);
        assert!(context(&text, text.len()).is_none());
    }
}
