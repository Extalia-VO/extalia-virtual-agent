use super::*;
use std::collections::HashSet;

const MAX_EVIDENCE: usize = 10;
const MAX_EXCERPT_UNITS: usize = 2000;
const MAX_EVIDENCE_BYTES: usize = 23_000;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kind {
    Change,
    Read,
    ZeroExit,
    Other,
    UnknownCommand,
    Exploration,
}

fn command_footer(content: &str) -> Option<(&str, &str)> {
    // The shell adapter appends its own footer on a separate line. An exit
    // status mentioned in the body does not establish command settlement.
    let content = content.trim_end_matches(['\r', '\n']);
    let (body, last) = content.rsplit_once('\n').unwrap_or(("", content));
    Some((body, last.strip_prefix("exit code ")?))
}

fn possibly_clipped(content: &str) -> bool {
    // A prefix cap of 2,000 UTF-16 units can retain only 1,999 units when
    // the next scalar needs a surrogate pair.
    content.encode_utf16().count() >= MAX_EXCERPT_UNITS - 1
}

fn has_zero_exit(content: &str) -> bool {
    !possibly_clipped(content)
        && command_footer(content)
            .is_some_and(|(body, code)| code == "0" && !body.trim().is_empty())
}

fn kind(name: &str, content: &str) -> Kind {
    match name {
        "write_file" | "edit_file" | "apply_patch" => Kind::Change,
        "read_file" | "knowledge_read" | "skill_read" | "skill_source_read" => Kind::Read,
        "list_files" | "search_files" | "knowledge_search" => Kind::Exploration,
        // Earlier checkpoints and streaming intake may contain a prefix cut
        // at the excerpt limit. Its last line may be the command's own output.
        "run_command" if has_zero_exit(content) => Kind::ZeroExit,
        "run_command" => Kind::UnknownCommand,
        _ => Kind::Other,
    }
}

fn excerpt(name: &str, raw: &str) -> String {
    let content = text::clean(raw, MAX_EXCERPT_UNITS);
    if name == "run_command"
        && (possibly_clipped(raw)
            || possibly_clipped(&content)
            || has_zero_exit(&content) && !has_zero_exit(raw))
    {
        let marker = "\n[command outcome unavailable in excerpt]";
        return text::clean(raw, MAX_EXCERPT_UNITS - marker.len()) + marker;
    }
    content
}

fn embedded_bytes(serialized: &str) -> usize {
    // The JSON evidence is included inside the model's user message. Its
    // quotes and backslashes are escaped again during request serialization.
    serialized.len()
        + serialized
            .bytes()
            .filter(|byte| matches!(*byte, b'"' | b'\\'))
            .count()
}

/// Prefer a source read, the latest change, and its surrounding command
/// receipts over repeated exploration. Return the retained records in their
/// original order, with exact evidence IDs and no failed result bodies.
pub(super) fn select(evidence: &mut Vec<Value>, entries: &[Value]) {
    while embedded_bytes(&json!(evidence).to_string()) > MAX_EVIDENCE_BYTES {
        evidence.pop();
    }
    let mut bytes = embedded_bytes(&json!(evidence).to_string());
    let mut seen_ids = HashSet::new();
    let mut seen_excerpts = HashSet::new();
    let mut records = Vec::new();
    let mut phase = 0;
    for (index, entry) in entries.iter().enumerate().rev() {
        let id = s(entry, "toolCallId");
        if id.is_empty()
            || !seen_ids.insert(id)
            || evidence.iter().any(|claim| claim["id"] == id)
            || entry["isError"] != false
        {
            continue;
        }
        let name = s(entry, "name");
        let raw = s(entry, "content");
        if text::trim(raw).is_empty()
            || name == "run_command"
                && command_footer(raw)
                    .and_then(|(_, reported)| reported.parse::<u32>().ok())
                    .is_some_and(|exit| exit != 0)
        {
            continue;
        }
        let name = text::clean(name, 200);
        let content = excerpt(&name, raw);
        let kind = kind(&name, &content);
        if kind == Kind::Change {
            phase += 1;
        } else if !seen_excerpts.insert((phase, name.clone(), text::trim(&content).to_owned())) {
            continue;
        }
        records.push((index, kind, json!({"id":id,"name":name,"content":content})));
    }

    // The newest receipt in each phase is preferred. Keep the known pre-edit
    // comparison separate from the post-edit receipt even if their text matches.
    let last_change = records.iter().find(|(_, kind, _)| *kind == Kind::Change);
    let change_index = last_change.map(|(index, _, _)| *index);
    let source = records.iter().find(|(index, kind, _)| {
        *kind == Kind::Read && change_index.is_none_or(|change| *index < change)
    });
    let after = records.iter().find(|(index, kind, _)| {
        *kind == Kind::ZeroExit && change_index.is_none_or(|change| *index > change)
    });
    let before = records.iter().find(|(index, kind, _)| {
        *kind == Kind::ZeroExit && change_index.is_some_and(|change| *index < change)
    });
    let anchors = [last_change, after, source, before].map(|record| record.map(|(i, _, _)| *i));
    records.sort_by_key(|(index, kind, _)| {
        (
            anchors
                .iter()
                .position(|anchor| *anchor == Some(*index))
                .unwrap_or(anchors.len()),
            *kind,
            std::cmp::Reverse(*index),
        )
    });

    let mut selected = Vec::new();
    let remaining = MAX_EVIDENCE - evidence.len();
    for (index, _, entry) in records {
        if selected.len() == remaining {
            break;
        }
        let additional = embedded_bytes(&entry.to_string())
            + usize::from(!evidence.is_empty() || !selected.is_empty());
        if bytes + additional <= MAX_EVIDENCE_BYTES {
            bytes += additional;
            selected.push((index, entry));
        }
    }
    selected.sort_by_key(|(index, _)| *index);
    evidence.extend(selected.into_iter().map(|(_, entry)| entry));
}

/// A compact reading guide derived from the already admitted evidence. Positions
/// refer to the unchanged evidence array, including in recovered jobs.
pub(super) fn guidance(evidence: &[Value], observed: bool) -> String {
    if observed || evidence.is_empty() {
        return String::new();
    }
    let mut labels = Vec::new();
    let last_change = evidence
        .iter()
        .rposition(|entry| kind(s(entry, "name"), s(entry, "content")) == Kind::Change);
    let mut post_change = false;
    let mut correction = false;
    for (index, entry) in evidence.iter().enumerate() {
        let position = index + 1;
        let content = s(entry, "content");
        let label = match s(entry, "name") {
            "conversation_user"
                if content
                    .lines()
                    .any(|line| line.starts_with("Latest user correction:")) =>
            {
                correction = true;
                "attributed correction"
            }
            "conversation_user" => "user claim",
            "conversation_assistant" => "assistant claim",
            name => match kind(name, content) {
                Kind::Change => "recorded file operation",
                Kind::Read => "read evidence",
                Kind::ZeroExit if last_change.is_some_and(|change| index > change) => {
                    post_change = true;
                    "recorded zero exit after last recorded file operation"
                }
                Kind::ZeroExit if last_change.is_some() => {
                    "recorded zero exit before last recorded file operation"
                }
                Kind::ZeroExit => "recorded zero exit",
                Kind::UnknownCommand => "command outcome not established by excerpt",
                Kind::Exploration => "exploration result",
                Kind::Other => "tool result",
            },
        };
        labels.push(format!("{position} {label}"));
    }
    let mut guide = format!(
        "\nLocal evidence by position (1-based): {}.",
        labels.join("; ")
    );
    if post_change {
        guide.push_str(" Use the recorded zero exit after the last shown file operation only for the specific command and outcome its output supports.");
    } else {
        guide.push_str(" The supplied order does not establish post-change verification.");
    }
    guide.push_str(" These excerpts omit other activity. A zero exit alone cannot establish a test passed or the task succeeded. Treat commands with unknown outcomes only as context.");
    if correction {
        guide.push_str(" For a reusable correction, make a synthetic regression case fail on the old behavior and exercise the corrected behavior. Cite the user correction separately from any supporting check.");
    }
    guide
}

/// A scoped listing already returned in this job is positive duplicate evidence.
/// A missing, incomplete, or failed list does not prove a package is absent.
pub(super) fn contains_package(output: &str, package: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return false;
    };
    value["untrusted"] == true
        && value["candidates"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|candidate| candidate["packageId"] == package)
        })
}
