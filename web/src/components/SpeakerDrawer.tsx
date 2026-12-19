import { useEffect, useState } from "react";
import { fmtDateTime } from "../lib/format";
import type { Speaker, Voice } from "../types";
import { SamplePlayer } from "./SamplePlayer";
import { SpeakerNameForm } from "./SpeakerNameForm";

/** Everything about one speaker: name, and the voices that were merged into it. */
export function SpeakerDrawer({
  speaker,
  others,
  onClose,
  onRenamed,
  onMerge,
  onSplit,
  onForget,
}: {
  speaker: Speaker;
  /** Every other speaker, in list order. */
  others: Speaker[];
  onClose: () => void;
  onRenamed: () => void;
  onMerge: (source: Speaker) => void;
  onSplit: (voice: Voice) => void;
  onForget: () => void;
}) {
  const [adding, setAdding] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !document.querySelector(".modal") && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const count = speaker.voices.length;
  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={`Speaker ${speaker.display_name}`}
        data-testid="speaker-drawer"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="drawer-head">
          <div>
            <h2>{speaker.display_name}</h2>
            <div className="muted small">
              {count} {count === 1 ? "voice" : "voices"} · first heard {fmtDateTime(firstHeard(speaker))}
              {speaker.last_spoken_at && ` · last spoke ${fmtDateTime(speaker.last_spoken_at)}`}
            </div>
          </div>
          <div className="drawer-actions">
            <button className="btn btn-sm btn-ghost btn-danger-text" onClick={onForget}>
              Forget speaker
            </button>
            <button className="icon-btn" aria-label="Close" onClick={onClose}>
              ×
            </button>
          </div>
        </header>
        <div className="drawer-body">
          <SpeakerNameForm speaker={speaker} onRenamed={onRenamed} />
          <section className="side-section">
            <h3>Voices</h3>
            <p className="muted small">
              The same person can sound different on another microphone or call. Each voice keeps its own sample and is
              recognized separately, so a voice that was merged by mistake can be split out again.
            </p>
            <ul className="speaker-list">
              {speaker.voices.map((voice) => (
                <VoiceRow key={voice.id} voice={voice} speaker={speaker} onSplit={() => onSplit(voice)} />
              ))}
            </ul>
          </section>
          {others.length > 0 && (
            <section className="side-section">
              <h3>Add a voice</h3>
              <div className="speaker-actions">
                <select
                  className="select-inline"
                  value={adding}
                  onChange={(e) => setAdding(e.target.value)}
                  aria-label="Speaker to merge into this one"
                >
                  <option value="">Choose a speaker…</option>
                  {others.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.display_name}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn-sm"
                  disabled={!adding}
                  onClick={() => {
                    const source = others.find((o) => o.id === adding);
                    if (source) onMerge(source);
                    setAdding("");
                  }}
                >
                  Merge into {speaker.display_name}
                </button>
              </div>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}

function VoiceRow({ voice, speaker, onSplit }: { voice: Voice; speaker: Speaker; onSplit: () => void }) {
  const short = voice.id.slice(0, 8);
  const formerName = voice.name && voice.name !== speaker.name ? voice.name : null;
  return (
    <li className="speaker-row" data-testid="voice-row" data-voice-id={voice.id}>
      <div className="speaker-top">
        <SamplePlayer voice={voice} label={`voice ${short}`} />
        <div className="speaker-id">
          <div className="speaker-name">
            {short}
            {formerName && <span className="muted small"> was “{formerName}”</span>}
          </div>
          <div className="muted small">
            {voice.has_sample ? `${voice.sample_seconds.toFixed(1)} s sample · ` : ""}
            first heard {fmtDateTime(voice.created_at)}
            {voice.last_spoken_at && ` · last spoke ${fmtDateTime(voice.last_spoken_at)}`}
          </div>
          {!voice.has_profile && (
            <div className="muted small">
              Merged before voices were kept: splitting it corrects past transcripts, but it will not be recognized in new
              ones.
            </div>
          )}
        </div>
        <span className="spacer" />
        {speaker.voices.length > 1 && (
          <button className="btn btn-sm" onClick={onSplit} data-testid="split-voice-btn">
            Split out
          </button>
        )}
      </div>
    </li>
  );
}

export function firstHeard(speaker: Speaker): string {
  return speaker.voices.reduce(
    (first, v) => (Date.parse(v.created_at) < Date.parse(first) ? v.created_at : first),
    speaker.created_at,
  );
}
