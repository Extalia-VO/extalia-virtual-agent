//! Obsidian link parser for a note body.
//!
//! Recognized, on one line: `[[Target]]`, `[[Target|display]]`, `[[Target#Heading]]`,
//! `[[Target#^block]]` (kept as heading `^block`), `[[folder/Target]]`, relative
//! `[[./Sibling]]` / `[[../Up]]`, vault-absolute `[[/Folder/Target]]`, and embeds
//! `![[...]]` (stored as links with `embed`). Inside a link `\|` is the display separator
//! (Obsidian's table form).
//!
//! Inline Markdown links and embeds use URL-encoded `.md` destinations. Their paths
//! are relative to the source note unless they start with `/` (the vault root).
//! External URLs, attachments, and heading-only references do not produce edges.
//!
//! Fenced blocks, same-line code spans, HTML and Obsidian `%%` comments, and escaped
//! opening brackets are ignored. Indented lines can be Obsidian list continuations.
//!
//! Edge types come from a line label before the first `:` of the line, ignoring list
//! markers, `**`/`__` and case: `Related:` → `related_to`, `Learned from:` →
//! `learned_from`, `Depends on:` → `depends_on`, `Supersedes:` → `supersedes`,
//! `Updates:` → `updates`, `Contradicts:` → `contradicts`,
//! `Used by:` → `used_by` (`_`/`-` count as spaces, so `learned_from:` works too). Every
//! link on such a line has that type; all other links are `links_to`.
//!
//! The note's display title is its first ATX level-1 heading (`# Title`) outside
//! fenced code and comment blocks.

use std::collections::HashMap;

pub const MAX_LINK_BYTES: usize = 512;
const MAX_TITLE_BYTES: usize = 512;
pub(super) const PARSER_REVISION: u32 = 2;

/// Typed edge kinds (ADR 0024 §4 plus plain wikilinks).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EdgeType {
    LinksTo,
    RelatedTo,
    LearnedFrom,
    DependsOn,
    Supersedes,
    Updates,
    Contradicts,
    UsedBy,
}

impl EdgeType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LinksTo => "links_to",
            Self::RelatedTo => "related_to",
            Self::LearnedFrom => "learned_from",
            Self::DependsOn => "depends_on",
            Self::Supersedes => "supersedes",
            Self::Updates => "updates",
            Self::Contradicts => "contradicts",
            Self::UsedBy => "used_by",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        Some(match text {
            "links_to" => Self::LinksTo,
            "related_to" => Self::RelatedTo,
            "learned_from" => Self::LearnedFrom,
            "depends_on" => Self::DependsOn,
            "supersedes" => Self::Supersedes,
            "updates" => Self::Updates,
            "contradicts" => Self::Contradicts,
            "used_by" => Self::UsedBy,
            _ => return None,
        })
    }
}

/// One link occurrence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    /// Target without the heading or display. Markdown paths are decoded and explicitly relative.
    pub target: String,
    pub heading: Option<String>,
    pub display: Option<String>,
    pub embed: bool,
    pub edge_type: EdgeType,
    /// 1-based line in the file.
    pub line: u32,
}

/// Links and display title of a body.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Parsed {
    pub title: Option<String>,
    pub links: Vec<Link>,
}

/// Parse `body`, whose first line is line `first_line` of the file.
pub fn parse(body: &str, first_line: u32) -> Parsed {
    let mut out = Parsed::default();
    let mut fence: Option<(char, usize)> = None;
    let mut comment = None;
    for (index, raw) in body.split('\n').enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let number = first_line.saturating_add(u32::try_from(index).unwrap_or(u32::MAX));
        if let Some((ch, len)) = fence {
            if let Some((close_ch, close_len, rest)) = fence_marker(line)
                && close_ch == ch
                && close_len >= len
                && rest.trim().is_empty()
            {
                fence = None;
            }
            continue;
        }
        if comment.is_none() {
            if let Some((ch, len, rest)) = fence_marker(line)
                && !(ch == '`' && rest.contains('`'))
            {
                fence = Some((ch, len));
                continue;
            }
            if out.title.is_none() {
                out.title = heading_title(line);
            }
        }
        let edge_type = line_label(line).unwrap_or(EdgeType::LinksTo);
        scan_line(line, number, edge_type, &mut comment, &mut out.links);
    }
    out
}

/// `(char, length, info string)` when the line opens or closes a fence.
fn fence_marker(line: &str) -> Option<(char, usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let ch = rest.chars().next().filter(|ch| matches!(ch, '`' | '~'))?;
    let len = rest.len() - rest.trim_start_matches(ch).len();
    (len >= 3).then(|| (ch, len, &rest[len..]))
}

fn heading_title(line: &str) -> Option<String> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = line[indent..].strip_prefix('#')?;
    if !(rest.is_empty() || rest.starts_with([' ', '\t'])) {
        return None;
    }
    let mut text = rest.trim();
    let without_closing = text.trim_end_matches('#');
    if without_closing.is_empty() || without_closing.ends_with([' ', '\t']) {
        text = without_closing.trim_end();
    }
    if text.is_empty() {
        return None;
    }
    Some(clip(text, MAX_TITLE_BYTES))
}

/// Cut at a character boundary to at most `max` bytes.
pub fn clip(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

fn line_label(line: &str) -> Option<EdgeType> {
    let (prefix, _) = line.split_once(':')?;
    if prefix.len() > 48 || prefix.contains(['[', '`', '\\']) {
        return None;
    }
    let mut text = prefix.trim_start();
    for marker in ["- ", "* ", "+ "] {
        if let Some(rest) = text.strip_prefix(marker) {
            text = rest;
            break;
        }
    }
    if let Some((number, rest)) = text.split_once(". ")
        && !number.is_empty()
        && number.bytes().all(|byte| byte.is_ascii_digit())
    {
        text = rest;
    }
    let label: String = text
        .trim()
        .trim_matches(['*', '_'])
        .chars()
        .map(|ch| if ch == '_' || ch == '-' { ' ' } else { ch })
        .collect::<String>()
        .to_lowercase();
    let label = label.split_whitespace().collect::<Vec<_>>().join(" ");
    Some(match label.as_str() {
        "related" | "related to" => EdgeType::RelatedTo,
        "learned from" => EdgeType::LearnedFrom,
        "depends on" => EdgeType::DependsOn,
        "supersedes" => EdgeType::Supersedes,
        "updates" => EdgeType::Updates,
        "contradicts" => EdgeType::Contradicts,
        "used by" => EdgeType::UsedBy,
        _ => return None,
    })
}

fn scan_line(
    line: &str,
    number: u32,
    edge_type: EdgeType,
    comment: &mut Option<&'static str>,
    links: &mut Vec<Link>,
) {
    let bytes = line.as_bytes();
    let code_runs = code_runs(line);
    let mut brackets = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if let Some(end) = *comment {
            let Some(close) = line[index..].find(end) else {
                return;
            };
            index += close + end.len();
            *comment = None;
            continue;
        }
        match bytes[index] {
            b'\\' if bytes.get(index + 1).is_some_and(u8::is_ascii_punctuation) => index += 2,
            b'`' => {
                let run = bytes[index..]
                    .iter()
                    .take_while(|byte| **byte == b'`')
                    .count();
                index += run;
                if let Some(positions) = code_runs.get(&run)
                    && let Some(close) = positions.get(positions.partition_point(|&at| at < index))
                {
                    index = close + run;
                }
            }
            b'%' if bytes[index..].starts_with(b"%%") => {
                *comment = Some("%%");
                brackets.clear();
                index += 2;
            }
            b'<' if bytes[index..].starts_with(b"<!--") => {
                *comment = Some("-->");
                brackets.clear();
                index += 4;
            }
            b'[' if bytes[index..].starts_with(b"[[") => {
                if let Some(end) = wiki_end(bytes, index + 2) {
                    let embed = is_embed(bytes, index);
                    if let Some(link) = wiki_link(&line[index + 2..end], embed, edge_type, number) {
                        links.push(link);
                    }
                    index = end + 2;
                } else {
                    index += 2;
                }
            }
            b'[' => {
                brackets.push((index, links.len()));
                index += 1;
            }
            b']' => {
                if let Some((open, previous_links)) = brackets.pop()
                    && bytes.get(index + 1) == Some(&b'(')
                    && let Some((href, next)) = markdown_destination(line, index + 2)
                {
                    let embed = is_embed(bytes, open);
                    links.truncate(previous_links);
                    if !embed {
                        brackets.clear();
                    }
                    let label = &line[open + 1..index];
                    if let Some(link) = markdown_link(href, label, embed, edge_type, number) {
                        links.push(link);
                    }
                    index = next;
                } else {
                    index += 1;
                }
            }
            _ => index += 1,
        }
    }
}

fn is_embed(bytes: &[u8], open: usize) -> bool {
    open > 0 && bytes[open - 1] == b'!' && !escaped(bytes, open - 1)
}

/// Whether the byte at `index` is preceded by an odd number of backslashes.
fn escaped(bytes: &[u8], index: usize) -> bool {
    bytes[..index]
        .iter()
        .rev()
        .take_while(|byte| **byte == b'\\')
        .count()
        % 2
        == 1
}

/// Index the backtick runs once, including runs that could close a span starting
/// earlier in the line. A backslash inside such a span is literal.
fn code_runs(line: &str) -> HashMap<usize, Vec<usize>> {
    let mut runs = HashMap::<usize, Vec<usize>>::new();
    let mut offset = 0;
    while let Some(next) = line[offset..].find('`') {
        let start = offset + next;
        let remaining = &line[start..];
        let run = remaining.len() - remaining.trim_start_matches('`').len();
        runs.entry(run).or_default().push(start);
        offset = start + run;
    }
    runs
}

fn wiki_end(bytes: &[u8], start: usize) -> Option<usize> {
    for end in start..bytes.len().min(start + MAX_LINK_BYTES + 1) {
        let rest = &bytes[end..];
        if rest.starts_with(b"]]") {
            return Some(end);
        }
        if [b"[[".as_slice(), b"%%", b"<!--"]
            .iter()
            .any(|marker| rest.starts_with(marker))
        {
            // Leave nested links and any comment opener for the main scanner.
            break;
        }
    }
    None
}

fn wiki_link(content: &str, embed: bool, edge_type: EdgeType, line: u32) -> Option<Link> {
    let (target_part, display) = match content.find('|') {
        Some(bar) => {
            let target = &content[..bar];
            let target = target.strip_suffix('\\').unwrap_or(target);
            (target, Some(&content[bar + 1..]))
        }
        None => (content, None),
    };
    let (target, heading) = match target_part.split_once('#') {
        Some((target, heading)) => (target, Some(heading)),
        None => (target_part, None),
    };
    let target = target.trim();
    if target.is_empty() || target.chars().any(char::is_control) {
        return None;
    }
    Some(Link {
        target: target.to_owned(),
        heading: heading.and_then(non_empty),
        display: display.and_then(non_empty),
        embed,
        edge_type,
        line,
    })
}

/// Return an inline link destination and the byte offset after its final `)`.
fn markdown_destination(line: &str, start: usize) -> Option<(&str, usize)> {
    // Three input bytes can encode one destination byte, plus room for a title.
    let bytes = &line.as_bytes()[start..];
    let bytes = &bytes[..bytes.len().min(MAX_LINK_BYTES * 4)];
    let mut index = skip_space(bytes, 0);
    let angle = bytes.get(index) == Some(&b'<');
    index += usize::from(angle);
    let begin = index;
    let mut depth = 0;
    loop {
        match *bytes.get(index)? {
            b'\\' if bytes.get(index + 1).is_some_and(u8::is_ascii_punctuation) => index += 1,
            b'>' if angle => break,
            b'<' => return None,
            b'(' if !angle => depth += 1,
            b')' if !angle && depth == 0 => break,
            b')' if !angle => depth -= 1,
            b' ' | b'\t' if !angle => break,
            _ => {}
        }
        index += 1;
    }
    if depth != 0 {
        return None;
    }
    let href = &line[start + begin..start + index];
    index += usize::from(angle);
    let after_href = skip_space(bytes, index);
    if bytes.get(after_href) == Some(&b')') {
        return Some((href, start + after_href + 1));
    }
    if after_href == index {
        return None;
    }
    let quote = match *bytes.get(after_href)? {
        b'(' => b')',
        quote @ (b'\'' | b'"') => quote,
        _ => return None,
    };
    index = after_href + 1;
    while *bytes.get(index)? != quote {
        if bytes[index] == b'\\' && bytes.get(index + 1).is_some_and(u8::is_ascii_punctuation) {
            index += 1;
        }
        index += 1;
    }
    let close = skip_space(bytes, index + 1);
    (bytes.get(close) == Some(&b')')).then_some((href, start + close + 1))
}

fn skip_space(bytes: &[u8], start: usize) -> usize {
    start
        + bytes[start..]
            .iter()
            .take_while(|byte| matches!(byte, b' ' | b'\t'))
            .count()
}

fn markdown_link(
    href: &str,
    label: &str,
    embed: bool,
    edge_type: EdgeType,
    line: u32,
) -> Option<Link> {
    let href = unescape(href);
    let (path, fragment) = href.split_once('#').unwrap_or((&href, ""));
    if path.contains('?') {
        return None;
    }
    let mut target = percent_decode(path)?;
    // Check after decoding, so escaped schemes, UNC paths and control bytes cannot
    // be mistaken for a path within the vault.
    let first_segment = target.split('/').next()?;
    if target.len() > MAX_LINK_BYTES
        || target.starts_with("//")
        || first_segment.contains(':')
        || target.contains('\\')
        || target.chars().any(char::is_control)
        || super::resolve::strip_md(&target) == target
    {
        return None;
    }
    if !(target.starts_with('/') || target.starts_with("./") || target.starts_with("../")) {
        target.insert_str(0, "./");
    }
    let heading = percent_decode(fragment).and_then(|text| {
        (!text.chars().any(char::is_control)).then(|| clip(text.trim(), MAX_LINK_BYTES))
    });
    let label = label.trim();
    Some(Link {
        target,
        heading: heading.filter(|text| !text.is_empty()),
        display: (!label.is_empty()).then(|| clip(label, MAX_LINK_BYTES)),
        embed,
        edge_type,
        line,
    })
}

fn unescape(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek().is_some_and(char::is_ascii_punctuation) {
            result.extend(chars.next());
        } else {
            result.push(ch);
        }
    }
    result
}

fn percent_decode(text: &str) -> Option<String> {
    let mut decoded = Vec::with_capacity(text.len());
    let mut bytes = text.as_bytes();
    while let [byte, rest @ ..] = bytes {
        if let [b'%', high, low, after @ ..] = bytes
            && let Some(high) = char::from(*high).to_digit(16)
            && let Some(low) = char::from(*low).to_digit(16)
        {
            decoded.push((high * 16 + low) as u8);
            bytes = after;
        } else {
            decoded.push(*byte);
            bytes = rest;
        }
    }
    String::from_utf8(decoded).ok()
}

fn non_empty(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_inline_note_links_and_preserves_path_semantics() {
        let parsed = parse(
            "Related: [[Wiki]] [Sibling](A%20B.md#Part%202) ![Embed](../Folder/%E6%9C%88.MD#^block)\n\
             [Child [nested]](sub/A\\(B\\).md) [Filename](A%23B.md)\n\
             [Root](</Vault/Named note.md> \"caption\") [Folder](<Notes/Another note.md>)",
            9,
        );
        let links: Vec<_> = parsed
            .links
            .iter()
            .map(|link| {
                (
                    link.target.as_str(),
                    link.heading.as_deref(),
                    link.display.as_deref(),
                    link.embed,
                    link.edge_type,
                    link.line,
                )
            })
            .collect();
        assert_eq!(
            links,
            [
                ("Wiki", None, None, false, EdgeType::RelatedTo, 9),
                (
                    "./A B.md",
                    Some("Part 2"),
                    Some("Sibling"),
                    false,
                    EdgeType::RelatedTo,
                    9
                ),
                (
                    "../Folder/月.MD",
                    Some("^block"),
                    Some("Embed"),
                    true,
                    EdgeType::RelatedTo,
                    9
                ),
                (
                    "./sub/A(B).md",
                    None,
                    Some("Child [nested]"),
                    false,
                    EdgeType::LinksTo,
                    10
                ),
                (
                    "./A#B.md",
                    None,
                    Some("Filename"),
                    false,
                    EdgeType::LinksTo,
                    10
                ),
                (
                    "/Vault/Named note.md",
                    None,
                    Some("Root"),
                    false,
                    EdgeType::LinksTo,
                    11
                ),
                (
                    "./Notes/Another note.md",
                    None,
                    Some("Folder"),
                    false,
                    EdgeType::LinksTo,
                    11
                ),
            ]
        );
    }

    #[test]
    fn ignores_comments_code_and_non_note_destinations() {
        let parsed = parse(
            r#"<!--
# Invisible heading
[[Hidden wiki]] [Hidden Markdown](hidden.md)
--> %% [[Hidden Obsidian]]
# Also invisible
``` this is a commented fence
%% [[First]]
# Actual heading
`%% [[Inline wiki]] [Inline Markdown](inline.md)` [Second](second.md)
~~~md
%% [[Fenced wiki]] [Fenced Markdown](fenced.md)
~~~
[[unclosed <!-- [[Hidden in comment]] --> [[Third]]
%% [[Hidden inline]] %% [[Fourth]]
\[Escaped](escape.md) \[[Escaped wiki]] \![Plain](plain.md)
[External [[Shadow]]](https://example.com/a.md) [Scheme](obsidian%3Aopen.md)
[Protocol relative](%2F%2Fexample.com/remote.md) [Attachment](image.png)
[Same note](#heading) [Invalid UTF-8](%FF.md) [Control](%00.md) [Windows](C:%5CTemp/a.md)
"#,
            1,
        );
        assert_eq!(parsed.title.as_deref(), Some("Actual heading"));
        let links: Vec<_> = parsed
            .links
            .iter()
            .map(|link| (link.target.as_str(), link.embed))
            .collect();
        assert_eq!(
            links,
            [
                ("First", false),
                ("./second.md", false),
                ("Third", false),
                ("Fourth", false),
                ("./plain.md", false),
            ]
        );
    }

    #[test]
    fn long_unclosed_constructs_allow_later_links() {
        let body = format!(
            "{} {} [[Oversized{}]] [Oversized]({}.md) [[Last]]",
            "[[unclosed ".repeat(16_384),
            "[unclosed ".repeat(16_384),
            "x".repeat(MAX_LINK_BYTES),
            "a".repeat(MAX_LINK_BYTES),
        );
        assert_eq!(parse(&body, 1).links[0].target, "Last");
    }
}
