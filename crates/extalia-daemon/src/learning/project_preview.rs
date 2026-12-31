//! The host quotes verbatim spans of this credential-masked projection. Keep short
//! documents byte-for-byte, and reserve space across the document for longer ones.
//! Three newlines form a hard break for the host evidence slicer, never a quote.
const LIMIT: usize = 8_000;
const SLOTS: usize = 10;
const WIDTH: usize = LIMIT / SLOTS - 3;

fn priority(text: &str) -> u8 {
    let mut best = 0;
    for line in text.lines() {
        let line = line.trim_start_matches([' ', '\t', '-', '*', '#', '>']);
        if line.len() < 12 || line.starts_with(['[', '|', '`', '!']) {
            continue;
        }
        let lower = line.to_ascii_lowercase();
        let score = if [
            "corrected",
            "supersedes",
            "replaced by",
            "rejected",
            "deprecated",
            "koreksi",
            "menggantikan",
            "dibatalkan",
            "tidak lagi",
        ]
        .iter()
        .any(|word| lower.contains(word))
        {
            4
        } else if [
            "decision",
            "decided",
            "accepted",
            "verified",
            "tests passed",
            "must ",
            "keputusan",
            "diputuskan",
            "wajib ",
            "harus ",
            "terverifikasi",
            "lulus",
        ]
        .iter()
        .any(|word| lower.contains(word))
        {
            3
        } else if line.len() > 45 {
            2
        } else {
            1
        };
        best = best.max(score);
    }
    best
}

pub(super) fn select(body: &str) -> String {
    let length = body.chars().count();
    if length <= LIMIT {
        return body.to_owned();
    }
    // Split near a line boundary. A single very long line is split on Unicode
    // scalar boundaries. Only ten borrowed candidates and one block are retained.
    let mut chosen = [None; SLOTS];
    let mut consider = |from: usize, to: usize| {
        let mut rest = &body[from..to];
        let mut offset = from;
        while !rest.is_empty() {
            let end = rest
                .char_indices()
                .nth(WIDTH)
                .map_or(rest.len(), |(i, _)| i);
            let window = &rest[..end];
            let window = if end < rest.len() {
                window
                    .rfind('\n')
                    .filter(|&i| i >= end / 2)
                    .map_or(window, |i| &window[..=i])
            } else {
                window
            };
            let size = window.len();
            let slot = (offset + size / 2) * SLOTS / body.len();
            let score = priority(window);
            let entry = &mut chosen[slot];
            if !window.trim().is_empty()
                && entry.is_none_or(|(prev, _)| score > prev || (score == prev && slot != 0))
            {
                *entry = Some((score, window));
            }
            rest = &rest[window.len()..];
            offset += size;
        }
    };
    // Decide which lines can enter a window *before* sampling. A window
    // starting halfway through a disabled Dataview block or comment would
    // otherwise have lost its opening delimiter.
    let mut fence: Option<(char, usize)> = None;
    let mut comment: Option<&str> = None;
    let mut begin = 0;
    let mut end = 0;
    for line in body.split_inclusive('\n') {
        let start = end;
        end += line.len();
        let raw = line.trim_start_matches([' ', '\t', '>']).trim_end();
        if let Some(close) = comment {
            if raw.contains(close) {
                comment = None;
            }
        } else if let Some((ch, width)) = fence {
            if raw.len() >= width && raw.trim_matches(ch).is_empty() {
                fence = None;
            }
        } else if raw.starts_with("```") || raw.starts_with("~~~") {
            let ch = raw.chars().next().unwrap();
            fence = Some((ch, raw.len() - raw.trim_start_matches(ch).len()));
        } else if let Some((at, marker, close)) = [("<!--", "-->"), ("%%", "%%")]
            .into_iter()
            .filter_map(|(marker, close)| raw.find(marker).map(|at| (at, marker, close)))
            .min_by_key(|part| part.0)
        {
            if !raw[at + marker.len()..].contains(close) {
                comment = Some(close);
            }
        } else {
            continue;
        }
        if begin < start {
            consider(begin, start);
        }
        begin = end;
    }
    if begin < end {
        consider(begin, end);
    }
    chosen
        .into_iter()
        .flatten()
        .map(|(_, part)| part)
        .collect::<Vec<_>>()
        .join("\n\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn short_and_non_ascii_notes_keep_exact_source_spans() {
        let short = "🗃".repeat(LIMIT);
        assert_eq!(select(&short), short);
        let long = format!(
            "{}\r\n{}\r\n{}",
            "🌳".repeat(15000),
            "Keputusan: Gunakan antrean lokal.",
            "baris panjang\r\n".repeat(3500)
        );
        let view = select(&long);
        assert!(view.chars().count() <= LIMIT);
        assert!(view.contains("Keputusan: Gunakan antrean lokal."));
        for segment in view.split("\n\n\n") {
            assert!(long.contains(segment));
        }
    }
    #[test]
    fn long_hidden_blocks_do_not_become_claims_at_a_sample_boundary() {
        let hidden = "Decision: do not quote this draft.\n".repeat(400);
        let note = format!(
            "Intro.\n%%\n{hidden}%%\n```dataview\n{hidden}```\nVerification: build passed."
        );
        let preview = select(&note);
        assert!(!preview.contains("draft"));
        assert!(preview.contains("Verification: build passed."));
    }

    #[test]
    fn late_decisions_and_verification_can_displace_navigation() {
        let toc = "- [Getting started](guide.md)\n".repeat(700);
        let long = format!(
            "{toc}Decision: store dates in UTC.\n{toc}Koreksi: gunakan zona lokal.\n{toc}Verification: 12 tests passed.\n"
        );
        let view = select(&long);
        for quote in [
            "Decision: store dates in UTC.",
            "Koreksi: gunakan zona lokal.",
            "Verification: 12 tests passed.",
        ] {
            assert!(view.contains(quote), "{quote}");
        }
        assert!(view.chars().count() <= LIMIT);
        assert_eq!(view, select(&long));
    }
}
