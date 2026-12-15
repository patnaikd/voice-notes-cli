"""Meeting names and the local check for transcripts without content."""
import pytest

from voice_notes.describe import has_content, is_default_title, parse_description


@pytest.mark.parametrize("title, default", [
    ("Meeting 09:30", True), ("Meeting", True), ("Meeting 9:30 recap", False), ("Meeting notes", False),
    ("Weekly planning", False)])
def test_default_titles(title, default):
    assert is_default_title(title) is default


@pytest.mark.parametrize("texts, content", [
    ([], False), (["", " ... "], False), (["Um, uh-huh.", "Yeah, okay."], False),
    (["[BLANK_AUDIO]", "(coughs)", "*music*"], False), (["Ship it."], True), (["Um, 42."], True),
    (["Да, начнём."], True)])
def test_has_content(texts, content):
    assert has_content(texts) is content


def test_parse_description():
    fenced = '```json\n{"meaningful": true, "title": "  \\"Budget   review.\\" "}\n```'
    assert parse_description(fenced) == {"meaningful": True, "title": "Budget review"}
    assert parse_description('{"meaningful": false, "title": ""}') == {"meaningful": False, "title": None}
    long = parse_description('{"meaningful": true, "title": "%s"}' % ("word " * 40))["title"]
    assert len(long) <= 81 and long.endswith("word…")
    for bad in ("no json", '{"title": "x"}', '{"meaningful": "yes"}', "[]"):
        with pytest.raises((ValueError, KeyError)):
            parse_description(bad)
