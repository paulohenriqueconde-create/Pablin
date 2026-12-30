#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_markdown_names_and_rejects_windows_aliases_and_traversal() {
        assert_eq!(
            note_filename("Reunião 01").as_deref(),
            Some("Reunião 01.md")
        );
        assert_eq!(note_filename("2026.12.MD").as_deref(), Some("2026.12.MD"));
        for invalid in [
            "",
            "../nota.md",
            r"..\nota.md",
            r"D:\nota.md",
            r"\\server\nota.md",
            "nota.md:extra",
            "nota.md ",
            "nota.",
            ".md",
            "CON.md",
            "lpt3.notas.md",
            "COM¹.md",
            "NUL .md",
            "CONOUT$.md",
            "a\0b.md",
            "a|b.md",
        ] {
            assert!(note_filename(invalid).is_none(), "{invalid:?}");
        }
        assert!(note_filename(&"a".repeat(256)).is_none());
    }

    #[test]
    fn extracts_unique_tags_and_ignores_headings_code_and_url_fragments() {
        let text = "# Título #Equipe\nParágrafo #equipe #ação #próximo-passo #dia_1. https://example.test/#ignorar\n`
                   #inline`\n```md\n#fora\n```\nOutro teste.";
        assert_eq!(tags(text), ["equipe", "ação", "próximo-passo", "dia_1"]);
        let (title, preview) = summary(text, "nota.md");
        assert_eq!(title, "Título #Equipe");
        assert!(preview.starts_with("Parágrafo"));
    }

    #[test]
    fn chooses_the_newest_timestamp_and_leaves_ties_untouched() {
        use Direction::*;
        assert_eq!(direction(Some(8), None), Upload);
        assert_eq!(direction(None, Some(8)), Download);
        assert_eq!(direction(Some(9), Some(8)), Upload);
        assert_eq!(direction(Some(8), Some(9)), Download);
        assert_eq!(direction(Some(8), Some(8)), Unchanged);
        assert_eq!(direction(None, None), Unchanged);
    }
}
use std::collections::HashSet;

pub(super) fn is_markdown(filename: &str) -> bool {
    filename
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("md"))
}

pub(super) fn note_filename(input: &str) -> Option<String> {
    if input.is_empty()
        || input != input.trim()
        || input.starts_with('.')
        || input.ends_with('.')
        || input
            .chars()
            .any(|ch| ch.is_control() || "<>:\"/\\|?*".contains(ch))
    {
        return None;
    }
    let has_extension = is_markdown(input);
    let stem = if has_extension {
        input.rsplit_once('.')?.0
    } else {
        input
    };
    if stem.is_empty() || stem.ends_with([' ', '.']) {
        return None;
    }
    let device = stem
        .split('.')
        .next()?
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    if matches!(
        device.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
    ) || device
        .strip_prefix("COM")
        .or_else(|| device.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    {
        return None;
    }
    let name = if has_extension {
        input.to_owned()
    } else {
        format!("{input}.md")
    };
    (name.len() <= 240 && name.encode_utf16().count() <= 180).then_some(name)
}

fn prose_lines(markdown: &str) -> impl Iterator<Item = &str> {
    let mut fence: Option<(char, usize)> = None;
    markdown.lines().filter_map(move |line| {
        let line = line.trim();
        if let Some(marker @ ('`' | '~')) = line.chars().next() {
            let width = line.chars().take_while(|ch| *ch == marker).count();
            if width >= 3 {
                match fence {
                    None => fence = Some((marker, width)),
                    Some((open, minimum))
                        if open == marker
                            && width >= minimum
                            && line[width..].trim().is_empty() =>
                    {
                        fence = None
                    }
                    _ => {}
                }
                return Some("");
            }
        }
        fence.is_none().then_some(line)
    })
}

fn heading(line: &str) -> Option<&str> {
    let text = line.trim_start_matches('#');
    let level = line.len() - text.len();
    (matches!(level, 1..=6) && text.starts_with(char::is_whitespace))
        .then(|| text.trim().trim_end_matches('#').trim_end())
        .filter(|text| !text.is_empty())
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", text[..end].trim_end()),
        None => text.to_owned(),
    }
}

pub(super) fn summary(markdown: &str, filename: &str) -> (String, String) {
    let title = prose_lines(markdown)
        .find_map(heading)
        .or_else(|| prose_lines(markdown).find(|line| !line.is_empty()))
        .unwrap_or_else(|| filename.rsplit_once('.').map_or(filename, |(stem, _)| stem));
    let preview: String = prose_lines(markdown)
        .filter(|line| heading(line).is_none())
        .flat_map(str::split_whitespace)
        .flat_map(|word| word.chars().chain(std::iter::once(' ')))
        .take(161)
        .collect();
    (clip(title, 100), clip(preview.trim_end(), 160))
}

pub(super) fn tags(markdown: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    let mut code_span = 0;
    for line in prose_lines(markdown) {
        if line.is_empty() {
            code_span = 0;
            continue;
        }
        let mut chars = line.char_indices().peekable();
        let mut previous = ' ';
        while let Some((index, ch)) = chars.next() {
            if ch == '`' {
                let mut count = 1;
                while chars.next_if(|(_, next)| *next == '`').is_some() {
                    count += 1;
                }
                if code_span == count {
                    code_span = 0;
                } else if code_span == 0 {
                    code_span = count;
                }
            } else if code_span == 0
                && ch == '#'
                && (previous.is_whitespace() || "([{>\"'".contains(previous))
            {
                let tail = &line[index + 1..];
                if tail.starts_with(char::is_alphanumeric) {
                    let tag: String = tail
                        .chars()
                        .take_while(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '-'))
                        .take(65)
                        .flat_map(char::to_lowercase)
                        .collect();
                    if tag.chars().count() <= 64 && seen.insert(tag.clone()) {
                        result.push(tag);
                    }
                }
            }
            previous = ch;
        }
    }
    result
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Direction {
    Upload,
    Download,
    Unchanged,
}

pub(super) fn direction(local: Option<i64>, remote: Option<i64>) -> Direction {
    match (local, remote) {
        (Some(local), Some(remote)) => match local.cmp(&remote) {
            std::cmp::Ordering::Greater => Direction::Upload,
            std::cmp::Ordering::Less => Direction::Download,
            std::cmp::Ordering::Equal => Direction::Unchanged,
        },
        (Some(_), None) => Direction::Upload,
        (None, Some(_)) => Direction::Download,
        (None, None) => Direction::Unchanged,
    }
}
