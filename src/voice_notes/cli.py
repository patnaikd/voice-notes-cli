import argparse
import asyncio
import importlib.metadata
import json
import math
import os
import platform
import signal
import subprocess
import sys
import threading
from datetime import datetime
from pathlib import Path

from . import config as user_config
from .capture import fluid_models_dir, helper_arguments, list_devices, parse_event, startup_timeout
from .native import build_helper
from .meter import AudioMeter
from .refine import CLI_ENV, claude_cli, refine
from .session import atomic_write, meeting_title, read_segments, render_transcript, timestamp
from .speakers import SpeakerRegistry, rerender_transcripts, short_id


def format_notes(journal: Path, title: str, model: str, *, registry=None) -> Path:
    segments = read_segments(journal)
    transcript = render_transcript(segments, title, registry)
    atomic_write(journal.parent / "transcript.md", transcript)
    if not any(s["text"].strip() for s in segments):
        raise RuntimeError("No finalized speech was captured; raw events are preserved")
    print(f"Formatting with {model}…", file=sys.stderr)
    notes = asyncio.run(refine(transcript, model, journal.parent))
    path = journal.parent / "notes.md"
    atomic_write(path, notes)
    return path


def record(args):
    input_file = getattr(args, "input_file", None)
    if args.engine == "fluid" and not args.locale.lower().startswith("en"):
        raise ValueError("--engine fluid transcribes English only; use --engine apple for other languages")
    if input_file:
        if args.engine != "fluid":
            raise ValueError("--input-file requires --engine fluid")
        if not Path(input_file).is_file():
            raise ValueError(f"Audio file not found: {input_file}")
    registry = SpeakerRegistry(getattr(args, "speakers_dir", None))
    helper = build_helper(args.build_dir)
    stamp = datetime.now().astimezone().strftime("%Y-%m-%d_%H-%M-%S")
    directory = args.output / stamp
    # Refuse to overwrite another meeting started in the same second.
    directory.mkdir(parents=True, exist_ok=False)
    journal_path = directory / "events.jsonl"
    atomic_write(directory / "meeting.json", json.dumps({
        "title": args.title, "started_at": datetime.now().astimezone().isoformat(),
        "engine": args.engine, "source": args.source, "app": args.app,
        "locale": args.locale, "model": args.model,
        "microphone": args.mic or "system default",
        **({"speakers_dir": str(Path(args.speakers_dir).resolve())} if args.engine == "fluid" else {}),
        **({"input_file": str(Path(input_file).resolve())} if input_file else {}),
    }, indent=2) + "\n")
    print(f"Meeting files: {directory.resolve()}", file=sys.stderr)
    failures = []
    sources = ["mic", "system"] if args.source == "both" else [args.source]
    meter = AudioMeter(sources, remote_label="Speaker", enabled=not args.no_meter)
    with journal_path.open("a", buffering=1) as journal:
        def receive(event):
            if event["type"] == "level":
                meter.update(event["source"], event["rms"], event["peak"])
                return
            if event["type"] != "partial":
                journal.write(json.dumps(event) + "\n")
                journal.flush()
                os.fsync(journal.fileno())
            if event["type"] == "error":
                failures.append(event["message"])
            if event["type"] == "segment":
                meter.print(f"[{timestamp(event['start'])}] {event['source']}: {event['text']}", stream=sys.stdout)
            elif event["type"] == "partial" and args.partials:
                meter.print(f"  … {event['source']}: {event['text']}", stream=sys.stdout)
            elif event["type"] == "error":
                meter.print(event["message"])
            elif "message" in event:
                meter.print(event["message"])
            if event["type"] == "ready":
                meter.start()

        process = None
        deadline = args.startup_timeout or startup_timeout(args.engine)
        timer = None
        startup_timer = None
        ready = threading.Event()
        old_signals = {}
        stop_requested = False

        def stop(*_):
            nonlocal stop_requested
            if stop_requested:
                return
            stop_requested = True
            if process and process.poll() is None:
                process.send_signal(signal.SIGTERM)
                # Give native recognizers time to finalize, then force exit.
                nonlocal timer
                timer = threading.Timer(20, force_stop)
                timer.daemon = True
                timer.start()

        def force_stop():
            if process and process.poll() is None:
                process.kill()

        try:
            if threading.current_thread() is threading.main_thread():
                for number in (signal.SIGINT, signal.SIGTERM):
                    old_signals[number] = signal.signal(number, stop)
            command = [str(helper), *helper_arguments(
                engine=args.engine, source=args.source, app=args.app, locale=args.locale, mic=args.mic,
                speakers_dir=args.speakers_dir, speaker_threshold=args.speaker_threshold,
                input_file=input_file, input_realtime=getattr(args, "input_realtime", False),
                models_dir=fluid_models_dir() if args.engine == "fluid" else None)]
            process = subprocess.Popen(command, stdout=subprocess.PIPE, text=True, start_new_session=True)

            def startup_expired():
                if not ready.is_set() and process.poll() is None:
                    message = (f"Capture did not become ready within {deadline:g} seconds. "
                               "Check macOS permissions and speech asset downloads; "
                               "increase --startup-timeout for first-time setup.")
                    failures.append(message)
                    meter.print(message)
                    stop()

            startup_timer = threading.Timer(deadline, startup_expired)
            startup_timer.daemon = True
            startup_timer.start()
            duration_timer = None
            try:
                for line in process.stdout:
                    try:
                        event = parse_event(line)
                    except ValueError as error:
                        failures.append(f"Invalid capture event: {error}. Saved speech was preserved.")
                        stop()
                        break
                    if event["type"] == "ready":
                        ready.set()
                        startup_timer.cancel()
                    if event["type"] == "ready" and args.duration:
                        duration_timer = threading.Timer(args.duration, stop)
                        duration_timer.daemon = True
                        duration_timer.start()
                    receive(event)
                code = process.wait()
                if code:
                    failures.append(f"Capture helper exited with status {code}")
            finally:
                if duration_timer:
                    duration_timer.cancel()
        finally:
            meter.close()
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            if timer:
                timer.cancel()
            if startup_timer:
                startup_timer.cancel()
            for number, handler in old_signals.items():
                signal.signal(number, handler)
            atomic_write(directory / "transcript.md",
                         render_transcript(read_segments(journal_path), args.title, registry))
    print(f"Transcript saved: {directory / 'transcript.md'}", file=sys.stderr)
    if failures:
        has_speech = any(segment["text"].strip() for segment in read_segments(journal_path))
        recovery = (f". Recover captured speech with: voice-notes refine '{journal_path}'"
                    if has_speech else ". No speech was captured; start a new recording after resolving the error.")
        raise RuntimeError("; ".join(failures) + recovery)
    if not args.no_refine:
        print(format_notes(journal_path, args.title, args.model, registry=registry))


APPLE_INTELLIGENCE_FIXES = {
    "deviceNotEligible": "not supported on this Mac (needs Apple silicon)",
    "appleIntelligenceNotEnabled": "turned off. Turn on Apple Intelligence in System Settings > "
                                   "Apple Intelligence & Siri",
    "modelNotReady": "still downloading. Keep the Mac on power and Wi-Fi, then run doctor again later",
}


def apple_intelligence_unsupported() -> str | None:
    """Why this computer cannot run Apple's on-device model at all, or None if it might."""
    if platform.system() != "Darwin" or int((platform.mac_ver()[0] or "0").split(".")[0]) < 26:
        return "not supported (needs macOS 26 or newer on Apple silicon)"
    if platform.machine() != "arm64":
        return "not supported on this Mac (needs Apple silicon)"
    return None


def apple_intelligence_line(status) -> str:
    """Plain-language status of the on-device model that offline notes would use."""
    unsupported = apple_intelligence_unsupported()
    if unsupported:
        return f"Apple Intelligence: {unsupported}"
    status = status or {}
    if status.get("status") == "available":
        return "Apple Intelligence: on-device model ready"
    if status.get("status") == "unavailable":
        reason = status.get("reason") or "unknown reason"
        return "Apple Intelligence: " + APPLE_INTELLIGENCE_FIXES.get(reason, f"unavailable ({reason})")
    return "Apple Intelligence: not supported (the helper was built without the Foundation Models framework)"


def doctor(args):
    print(f"macOS: {platform.mac_ver()[0] or 'not macOS'}; architecture: {platform.machine()}")
    try:
        print(f"claude-agent-sdk: {importlib.metadata.version('claude-agent-sdk')}")
    except importlib.metadata.PackageNotFoundError:
        print("claude-agent-sdk: not installed")
    enrolled = SpeakerRegistry(args.speakers_dir).list()
    print(f"Speaker registry: {args.speakers_dir} ({len(enrolled)} enrolled, "
          f"{sum(1 for speaker in enrolled if speaker['name']) } named)")
    print("Claude CLI: " + (claude_cli() or "bundled with claude-agent-sdk"))
    print("ANTHROPIC_API_KEY: " + ("set" if os.environ.get("ANTHROPIC_API_KEY") else "not set; Claude Code login may be usable"))
    if apple_intelligence_unsupported():
        # Say so before the helper build, which fails on older macOS.
        print(apple_intelligence_line(None))
    result = subprocess.run([str(build_helper(args.build_dir)), "--doctor"], capture_output=True, text=True, timeout=30)
    if result.returncode:
        raise RuntimeError(result.stderr or result.stdout)
    for line in result.stdout.splitlines():
        status = json.loads(line)
        if status.get("type") == "error":
            raise RuntimeError(status["message"])
        if status.get("type") == "doctor":
            intelligence = status.pop("apple_intelligence", None)
            if not apple_intelligence_unsupported():
                print(apple_intelligence_line(intelligence))
        print(json.dumps(status, indent=2))


def local_time(value) -> str:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return ""


def manage_speakers(args):
    registry = SpeakerRegistry(args.speakers_dir)

    def corrected(identifiers):
        updated = rerender_transcripts(args.meetings, registry, set(identifiers))
        print(f"Corrected {len(updated)} transcript(s) in {args.meetings}. "
              "Regenerate notes with: voice-notes refine <meeting>/events.jsonl" if updated else
              f"No transcripts in {args.meetings} mention this speaker.")

    if args.action == "list":
        speakers = registry.list()
        if not speakers:
            print(f"No speakers enrolled yet in {registry.root}. Record with --engine fluid to enroll voices.")
            return
        print(f"{'ID':<9} {'Name':<24} {'Sample':>7}  First heard")
        for speaker in speakers:
            print(f"{short_id(speaker['id']):<9} {(speaker['name'] or '(unnamed)')[:24]:<24} "
                  f"{speaker['sample_seconds']:>6.0f}s  {local_time(speaker['created_at'])}")
            for voice in speaker["voices"][1:]:
                print(f"  + {short_id(voice['id'])}  {'merged voice':<21} "
                      f"{voice['sample_seconds']:>6.0f}s  {local_time(voice['created_at'])}")
        print(f"\nListen: voice-notes speakers play <ID>    Name: voice-notes speakers name <ID> \"Name\"")
    elif args.action == "play":
        identifier = registry.find(args.speaker)
        sample = registry.sample_path(identifier)
        if not sample.is_file():
            raise RuntimeError(f"Speaker {short_id(identifier)} has no saved voice sample")
        print(f"Playing {registry.display_name(identifier)} ({short_id(identifier)})…")
        subprocess.run(["afplay", str(sample)], check=True)
    elif args.action == "name":
        identifier = registry.set_name(registry.find(args.speaker), args.name)
        print(f"{short_id(identifier)} is now {registry.display_name(identifier)}.")
        corrected([identifier])
    elif args.action == "merge":
        source, target = registry.find(args.source), registry.find(args.target)
        registry.merge(source, target)
        print(f"Merged {short_id(source)} into {short_id(target)} ({registry.display_name(target)}).")
        corrected([target])
    elif args.action == "split":
        speaker, voice = registry.split(registry.find_voice(args.voice))
        print(f"Split {short_id(voice)} ({registry.display_name(voice)}) out of {registry.display_name(speaker)}.")
        corrected([speaker, voice])
    elif args.action == "forget":
        identifier = registry.find(args.speaker)
        label = f"{registry.display_name(identifier)} ({short_id(identifier)})"
        if not args.yes:
            if not sys.stdin.isatty():
                raise RuntimeError("Refusing to delete voice data without --yes")
            if input(f"Permanently delete the voice data for {label}? [y/N] ").strip().lower() != "y":
                print("Nothing deleted.")
                return
        voices = registry.forget(identifier)
        print(f"Deleted {label}. Past transcripts will show this voice as an unknown speaker.")
        corrected(voices)


def positive(value):
    number = float(value)
    if not math.isfinite(number) or number <= 0:
        raise argparse.ArgumentTypeError("must be a positive finite number")
    return number


def env_float(name):
    value = os.environ.get(name)
    return float(value) if value else None


def devices(args):
    payload = list_devices([str(build_helper(args.build_dir))])
    for heading, key in [("Microphones", "microphones"), ("Output devices", "outputs")]:
        print(heading + ":")
        for device in payload[key]:
            mark = " [system default]" if device["default"] else ""
            print(f"  {device['name']}{mark}\n    UID: {device['uid']}")
    print('\nSelect an input with: voice-notes record --mic "Microphone name or UID"')


# Command-line attribute -> config key. Every subcommand that has one of these reads it from the config.
CONFIG_FIELDS = {"output": "meetings_dir", "data_dir": "meetings_dir", "meetings": "meetings_dir",
                 "speakers_dir": "speakers_dir", "claude_cli": "claude_cli", "engine": "engine", "locale": "locale",
                 "source": "source", "mic": "mic", "model": "model", "port": "port"}
PATH_FIELDS = {"output", "data_dir", "meetings", "speakers_dir"}
COMMAND_DEFAULTS = {"engine": "apple"}  # `record` when no engine is configured; the web interface keeps its own


def apply_config(args):
    """Fill options left off the command line: environment, then config file, then defaults."""
    flags = {key: getattr(args, attr) for attr, key in CONFIG_FIELDS.items() if getattr(args, attr, None) is not None}
    values, sources = user_config.resolve(flags)
    for attr, key in CONFIG_FIELDS.items():
        if hasattr(args, attr) and getattr(args, attr) is None:
            value = values[key] if values[key] is not None else COMMAND_DEFAULTS.get(attr)
            setattr(args, attr, Path(value).expanduser() if attr in PATH_FIELDS and value is not None else value)
    if not hasattr(args, "port"):
        args.port = values["port"]
    if not hasattr(args, "data_dir"):
        args.data_dir = Path(values["meetings_dir"]).expanduser()
    args.settings, args.config_sources = values, sources


def configure(args) -> int:
    if args.set or args.unset:
        changes = dict(user_config.parse_assignment(item) for item in args.set)
        for key in args.unset:
            key = key.strip().replace("-", "_")
            user_config.validate(key, None)  # rejects unknown keys
            changes[key] = None
        path = user_config.save(changes)
        print(f"Saved {path}")
    elif not args.show:
        if not sys.stdin.isatty():
            raise RuntimeError("configure needs a terminal; use --set KEY=VALUE or --show in scripts")
        try:
            changes = user_config.interactive()
        except EOFError:
            print("\nNothing saved.")
            return 1
        path = user_config.save(changes)
        print(f"Saved {path}" + ("" if changes else " (no changes)"))
        if platform.system() == "Darwin":
            print("Create a double-clickable app: voice-notes launcher install")
        print("A running web interface or login service picks up changes when it restarts "
              "(voice-notes service install restarts the service).")
    print(user_config.show({key: getattr(args, key) for key in ("speakers_dir", "claude_cli")
                            if getattr(args, key) is not None}))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Transcribe a macOS meeting locally and write Claude notes.",
        epilog="Settings come from command-line flags, then VOICE_NOTES_* environment variables, then "
               "~/.voice-notes-config.json (see `voice-notes configure`), then built-in defaults.")
    parser.add_argument("--build-dir", type=Path, default=Path(".build"))
    parser.add_argument("--speakers-dir", type=Path,
                        help="Speaker registry (default: ~/.voice-notes/speakers; env VOICE_NOTES_SPEAKERS)")
    parser.add_argument("--claude-cli", metavar="PATH",
                        help="Claude Code CLI to use instead of the one bundled with the Agent SDK "
                             "(env VOICE_NOTES_CLAUDE_CLI)")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("doctor", help="Check native speech availability, dependencies, and permissions")
    sub.add_parser("build", help="Compile the native capture helper")
    sub.add_parser("devices", help="List microphones and output devices, including system defaults")
    rec = sub.add_parser("record", help="Start recording; stop and format with Ctrl-C")
    rec.add_argument("--engine", choices=["apple", "fluid"],
                     help="apple (default): Apple SpeechAnalyzer; "
                          "fluid: FluidAudio streaming recognition with named speaker identification (English)")
    rec.add_argument("--speaker-threshold", type=float, default=0.70,
                     help="Voice similarity (0-1) needed to match a known speaker with --engine fluid (default: 0.70)")
    rec.add_argument("--input-file", type=Path, help="Transcribe an audio file instead of recording (--engine fluid)")
    rec.add_argument("--input-realtime", action="store_true", help="Feed --input-file at live speed to test latency")
    rec.add_argument("--source", choices=["both", "mic", "system"], help="Audio to capture (default: both)")
    rec.add_argument("--app", default="all", help="Capture all system audio (default), or filter by app bundle ID")
    rec.add_argument("--mic", help="Input device name or UID (default: macOS default input)")
    rec.add_argument("--title", default="Meeting")
    rec.add_argument("--locale", help="Speech recognition locale (default: en-US)")
    rec.add_argument("--partials", action="store_true", help="Also print in-progress text")
    rec.add_argument("--no-meter", action="store_true", help="Hide live microphone and speaker audio meters")
    rec.add_argument("--duration", type=positive, help="Automatically stop after this many recording seconds")
    rec.add_argument("--startup-timeout", type=positive, default=None,
                     help="Seconds to wait for capture readiness (default: 120; 600 for --engine fluid)")
    rec.add_argument("--no-refine", action="store_true", help="Keep transcription entirely local")
    rec.add_argument("--output", type=Path, help="Meetings folder (default: meetings)")
    rec.add_argument("--model", help="Claude model alias or ID (default: claude-haiku-5-5)")
    fmt = sub.add_parser("refine", help="Format or recover an existing meeting journal")
    fmt.add_argument("journal", type=Path)
    fmt.add_argument("--title")
    fmt.add_argument("--model", help="Claude model alias or ID (default: claude-haiku-5-5)")
    render = sub.add_parser("transcript", help="Re-render transcript.md from a journal using current speaker names")
    render.add_argument("journal", type=Path)
    render.add_argument("--title")
    speakers = sub.add_parser("speakers", help="List, listen to, name, merge, split, or forget enrolled speakers")
    speakers.add_argument("--meetings", type=Path,
                          help="Meetings folder whose transcripts are corrected when a speaker changes (default: meetings)")
    actions = speakers.add_subparsers(dest="action", required=True)
    actions.add_parser("list", help="Show enrolled speakers")
    for action, text in (("play", "Play a speaker's saved voice sample"),
                         ("name", "Name a speaker and correct past transcripts"),
                         ("forget", "Delete a speaker's voice data")):
        item = actions.add_parser(action, help=text)
        item.add_argument("speaker", help="UUID, unique UUID prefix (4+ characters), or name")
        if action == "name":
            item.add_argument("name")
        if action == "forget":
            item.add_argument("--yes", action="store_true", help="Do not ask for confirmation")
    merge = actions.add_parser("merge", help="Merge a duplicate speaker into another")
    merge.add_argument("source", help="Speaker to remove")
    merge.add_argument("target", help="Speaker to keep")
    split = actions.add_parser("split", help="Undo a merge: make one voice a speaker of its own again")
    split.add_argument("voice", help="Voice ID shown by `speakers list`: UUID, unique prefix (4+ characters), or name")
    web = sub.add_parser("serve", help="Run the browser interface (all-day recording, segments, async notes)")
    web.add_argument("--host", default="127.0.0.1")
    web.add_argument("--port", type=int, help="Port (default: 8765)")
    web.add_argument("--data-dir", type=Path, help="Meetings folder (default: meetings)")
    web.add_argument("--open", action="store_true", help="Open the interface in the default browser")
    web.add_argument("--allow-remote", action="store_true",
                     help="Allow a non-loopback --host (there is no authentication)")
    hidden = argparse.SUPPRESS
    web.add_argument("--segment-seconds", type=positive, default=env_float("VOICE_NOTES_SEGMENT_SECONDS"), help=hidden)
    web.add_argument("--grace-seconds", type=float, default=env_float("VOICE_NOTES_GRACE_SECONDS"), help=hidden)
    web.add_argument("--stall-seconds", type=positive, default=env_float("VOICE_NOTES_STALL_SECONDS"), help=hidden)
    web.add_argument("--helper-command", default=os.environ.get("VOICE_NOTES_HELPER_COMMAND") or None, help=hidden)
    web.add_argument("--fake-llm", action="store_true", default=os.environ.get("VOICE_NOTES_FAKE_LLM") == "1",
                     help=hidden)
    svc = sub.add_parser("service", help="Install, remove, or inspect the launchd agent that runs serve")
    svc.add_argument("action", choices=["install", "uninstall", "status"])
    svc.add_argument("--port", type=int, help="Pin a port instead of reading it from the config file")
    svc.add_argument("--data-dir", type=Path, help="Pin a meetings folder instead of reading it from the config file")
    conf = sub.add_parser("configure", help=f"Set up the meetings folder, speech recognition, Claude model and CLI "
                                            f"(saved in ~/.voice-notes-config.json)",
                          description="Without options, asks for each setting with its current value as the "
                                      "default. Settings: " + ", ".join(user_config.BY_KEY))
    conf.add_argument("--show", action="store_true", help="Print the effective settings and where each comes from")
    conf.add_argument("--set", action="append", default=[], metavar="KEY=VALUE", help="Save a setting (repeatable)")
    conf.add_argument("--unset", action="append", default=[], metavar="KEY", help="Remove a setting (repeatable)")
    launch = sub.add_parser("launcher", help="Create a double-clickable Voice Notes.app, or open the web interface")
    launch.add_argument("action", choices=["install", "uninstall", "open"],
                        help="install/uninstall: the app in --dest; open: start the server if needed and open "
                             "the browser (what the app runs)")
    launch.add_argument("--dest", type=Path, default=Path("~/Applications"),
                        help="Folder for Voice Notes.app (default: ~/Applications)")
    args = parser.parse_args(argv)
    try:
        from dotenv import load_dotenv
        load_dotenv(dotenv_path=Path.cwd() / ".env", override=False)
        if args.command == "configure":
            return configure(args)
        apply_config(args)
        if args.claude_cli:
            # Through the environment so the refine worker, the server and the launchd agent all see it.
            os.environ[CLI_ENV] = args.claude_cli
        if args.command == "record":
            record(args)
        elif args.command == "serve":
            from .web.app import serve
            return serve(args)
        elif args.command == "service":
            from .web import service
            return service.main(args)
        elif args.command == "doctor":
            doctor(args)
        elif args.command == "speakers":
            manage_speakers(args)
        elif args.command == "transcript":
            registry = SpeakerRegistry(args.speakers_dir)
            title = args.title or meeting_title(args.journal.parent)
            path = args.journal.parent / "transcript.md"
            atomic_write(path, render_transcript(read_segments(args.journal), title, registry))
            print(path)
        elif args.command == "build":
            print(build_helper(args.build_dir))
        elif args.command == "devices":
            devices(args)
        elif args.command == "launcher":
            from . import launcher
            return launcher.main(args)
        elif args.command == "refine":
            title = args.title or meeting_title(args.journal.parent)
            print(format_notes(args.journal, title, args.model, registry=SpeakerRegistry(args.speakers_dir)))
    except KeyboardInterrupt:
        print("voice-notes: Interrupted. Saved transcripts and formatting checkpoints are preserved.", file=sys.stderr)
        return 130
    except Exception as error:
        print(f"voice-notes: {error or 'interrupted'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
