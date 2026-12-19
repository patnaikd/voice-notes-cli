"""Persistent speaker registry shared by recordings.

The Swift helper creates and updates one directory per speaker UUID:

    <root>/<uuid>/speaker.json   name, embedding, timestamps, optional merged_into
    <root>/<uuid>/sample.wav     up to 60 s of that speaker's speech

Each directory is one voice. Merging speakers only points one at another with
`merged_into`, so every voice keeps its embedding, sample and name and can be
split out again. A speaker is a voice that is not merged into another one.

Transcript journals store only UUIDs. Names are looked up when a transcript is
rendered, so naming a speaker later corrects every past transcript.
"""
from __future__ import annotations

import json
import os
import re
import uuid as uuid_module
from datetime import datetime
from pathlib import Path

from .session import atomic_write, meeting_title, read_segments, render_transcript

DEFAULT_DIR = Path(os.environ.get("VOICE_NOTES_SPEAKERS") or Path.home() / ".voice-notes" / "speakers")
MAX_NAME_LENGTH = 100


def is_uuid(value) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return str(uuid_module.UUID(value)).lower() == value.lower()
    except ValueError:
        return False


def short_id(identifier: str) -> str:
    return identifier[:8].lower()


def clean_name(name: str) -> str:
    name = re.sub(r"\s+", " ", name or "").strip()
    if not name:
        raise ValueError("A speaker name cannot be empty")
    if len(name) > MAX_NAME_LENGTH:
        raise ValueError(f"A speaker name can have at most {MAX_NAME_LENGTH} characters")
    return name


class SpeakerRegistry:
    def __init__(self, root: Path | None = None):
        self.root = Path(root) if root is not None else DEFAULT_DIR
        # speaker.json contents keyed by path, reused while the file's mtime and size are unchanged.
        self._cache: dict[Path, tuple[tuple[int, int], dict]] = {}

    def cached(self) -> "CachedNames":
        """A display-name lookup memoized for one render; it does not see later registry changes."""
        return CachedNames(self)

    def _directory(self, identifier: str) -> Path:
        if not is_uuid(identifier):
            raise ValueError(f"Not a speaker UUID: {identifier!r}")
        return self.root / identifier.lower()

    def sample_path(self, identifier: str) -> Path:
        return self._directory(identifier) / "sample.wav"

    def read(self, identifier: str) -> dict | None:
        path = self._directory(identifier) / "speaker.json"
        try:
            info = path.stat()
            key = (info.st_mtime_ns, info.st_size)
            hit = self._cache.get(path)
            if hit and hit[0] == key:
                return dict(hit[1])
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            self._cache.pop(path, None)
            return None
        if not isinstance(data, dict):
            return None
        self._cache[path] = (key, data)
        return dict(data)

    def _write(self, identifier: str, data: dict) -> None:
        data["updated_at"] = datetime.now().astimezone().isoformat()
        atomic_write(self._directory(identifier) / "speaker.json", json.dumps(data, indent=2) + "\n")

    def resolve(self, identifier: str) -> str:
        """Follow `merged_into` links to the speaker a voice belongs to."""
        seen = set()
        current = identifier.lower()
        while current not in seen:
            seen.add(current)
            data = self.read(current)
            target = data.get("merged_into") if data else None
            if not is_uuid(target):
                return current
            current = target.lower()
        return identifier.lower()

    def display_name(self, identifier: str) -> str:
        identifier = self.resolve(identifier)
        data = self.read(identifier)
        name = data.get("name") if data else None
        return name if isinstance(name, str) and name.strip() else short_id(identifier)

    def list(self) -> list[dict]:
        """Every speaker with its `voices`: the speaker's own voice first, then the voices merged into it."""
        records = {}
        if self.root.is_dir():
            for entry in sorted(self.root.iterdir()):
                data = self.read(entry.name) if is_uuid(entry.name) else None
                if data:
                    records[entry.name.lower()] = data
        groups: dict[str, list[dict]] = {}
        for identifier, data in records.items():
            groups.setdefault(self.resolve(identifier), []).append({
                "id": identifier, "name": data.get("name"),
                "created_at": data.get("created_at"), "updated_at": data.get("updated_at"),
                "sample_seconds": float(data.get("sample_seconds") or 0),
                "has_sample": self.sample_path(identifier).is_file(),
                # Voices merged by older versions kept no voice profile, so they are not recognized any more.
                "has_profile": isinstance(data.get("embedding"), list),
            })
        speakers = []
        for identifier, voices in groups.items():
            if identifier not in records or is_uuid(records[identifier].get("merged_into")):
                continue
            voices.sort(key=lambda voice: (voice["id"] != identifier, voice["created_at"] or ""))
            speakers.append({**voices[0], "voices": voices})
        return sorted(speakers, key=lambda speaker: speaker.get("created_at") or "")

    def voices(self, identifier: str) -> list[str]:
        """The ids of every voice of the speaker that `identifier` belongs to, the speaker's own first."""
        identifier = self.resolve(identifier)
        return next(([voice["id"] for voice in speaker["voices"]] for speaker in self.list()
                     if speaker["id"] == identifier), [])

    def find(self, reference: str) -> str:
        """Resolve a full UUID, a unique UUID prefix, or a unique name."""
        return self._find(reference, self.list(), "speaker")

    def find_voice(self, reference: str) -> str:
        """Like `find`, but also finds voices that were merged into a speaker."""
        return self._find(reference, [voice for speaker in self.list() for voice in speaker["voices"]], "voice")

    def _find(self, reference: str, candidates: list[dict], kind: str) -> str:
        reference = reference.strip().lower()
        exact = [s["id"] for s in candidates if s["id"] == reference]
        if exact:
            return exact[0]
        matches = [s["id"] for s in candidates if len(reference) >= 4 and s["id"].startswith(reference)]
        if not matches:
            matches = [s["id"] for s in candidates if (s["name"] or "").lower() == reference]
        if not matches:
            raise ValueError(f"No {kind} matches {reference!r}. Run: voice-notes speakers list")
        if len(matches) > 1:
            raise ValueError(f"{reference!r} matches {len(matches)} {kind}s; use more of the UUID")
        return matches[0]

    def set_name(self, identifier: str, name: str) -> str:
        identifier = self.resolve(identifier)
        data = self.read(identifier)
        if data is None:
            raise ValueError(f"Unknown speaker {identifier}")
        data["name"] = clean_name(name)
        data.pop("name_from", None)
        self._write(identifier, data)
        return identifier

    def merge(self, source: str, target: str) -> str:
        """Make `source` one of the voices of `target`. Its embedding, sample and name are kept: the helper goes
        on recognizing it as a voice of its own, and `split` can take it out again."""
        source, target = self.resolve(source), self.resolve(target)
        if source == target:
            raise ValueError("Choose two different speakers to merge")
        source_data, target_data = self.read(source), self.read(target)
        if source_data is None or target_data is None:
            raise ValueError("Both speakers must exist")
        if not (target_data.get("name") or "").strip() and source_data.get("name"):
            # Remember where the name came from, so splitting that voice out gives the name back.
            target_data.update(name=source_data["name"], name_from=source)
            self._write(target, target_data)
        source_data["merged_into"] = target
        self._write(source, source_data)
        return target

    def split(self, voice: str) -> tuple[str, str]:
        """Make one voice a speaker of its own again; returns (the speaker it left, the voice).

        Splitting out the voice that a speaker's id belongs to hands the name and the other voices to the
        next voice, because journals identify lines by voice."""
        voice = voice.lower()
        data = self.read(voice)
        if data is None:
            raise ValueError(f"Unknown voice {voice}")
        speaker = self.resolve(voice)
        others = [other for other in self.voices(speaker) if other != voice]
        if not others:
            raise ValueError("This is the speaker's only voice")
        speaker_data = self.read(speaker)
        name_from = speaker_data.pop("name_from", None)
        keep = others[0]
        if voice == speaker:
            heir = self.read(keep)
            heir.pop("merged_into", None)
            heir["name"] = speaker_data.get("name")
            self._write(keep, heir)
            data["name"] = None
            data.pop("name_from", None)
        elif name_from == voice:
            speaker_data["name"] = None
            self._write(speaker, speaker_data)
        # Voices merged into the one that leaves stay with the speaker.
        for other in others[1:] if voice == speaker else others:
            other_data = self.read(other)
            if other != keep and (other_data.get("merged_into") or "").lower() != keep:
                self._write(other, {**other_data, "merged_into": keep})
        data.pop("merged_into", None)
        self._write(voice, data)
        return keep, voice

    def forget(self, identifier: str) -> list[str]:
        """Delete the data of all of a speaker's voices; returns their ids. Old transcripts show them as unknown."""
        voices = self.voices(identifier)
        if not voices:
            raise ValueError(f"Unknown speaker {identifier}")
        for voice in reversed(voices):  # the speaker itself last, so an interrupted deletion can be repeated
            directory = self._directory(voice)
            for path in directory.iterdir():
                path.unlink()
            directory.rmdir()
        return voices


class CachedNames:
    """Memoized `display_name` for rendering many lines; speakers are read once each."""

    def __init__(self, registry: SpeakerRegistry):
        self.registry, self.names, self.resolved = registry, {}, {}

    def cached(self) -> "CachedNames":
        return self

    def resolve(self, identifier: str) -> str:
        if identifier not in self.resolved:
            self.resolved[identifier] = self.registry.resolve(identifier)
        return self.resolved[identifier]

    def display_name(self, identifier: str) -> str:
        if identifier not in self.names:
            self.names[identifier] = self.registry.display_name(identifier)
        return self.names[identifier]


def rerender_transcripts(meetings: Path, registry: SpeakerRegistry, speakers: set[str] | None = None) -> list[Path]:
    """Re-render transcript.md for meetings that mention the given speakers (or all of them)."""
    updated = []
    if not Path(meetings).is_dir():
        return updated
    affected = {registry.resolve(identifier) for identifier in speakers} if speakers else None
    names = registry.cached()
    for journal in sorted(Path(meetings).glob("*/events.jsonl")):
        try:
            segments = read_segments(journal)
        except (OSError, ValueError):
            continue
        mentioned = {names.resolve(s["speaker_uuid"]) for s in segments if s.get("speaker_uuid")}
        if not mentioned or (affected is not None and not (mentioned & affected)):
            continue
        atomic_write(journal.parent / "transcript.md",
                     render_transcript(segments, meeting_title(journal.parent), names))
        updated.append(journal.parent / "transcript.md")
    return updated
