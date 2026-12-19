import { memo, useCallback, useState } from "react";
import { api } from "../api/client";
import { fmtDateTime } from "../lib/format";
import { useAppState, useDispatch } from "../state/store";
import type { Speaker, Voice } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";
import { SamplePlayer } from "./SamplePlayer";
import { firstHeard, SpeakerDrawer } from "./SpeakerDrawer";
import { SpeakerNameForm } from "./SpeakerNameForm";

type Pending =
  | { kind: "forget"; speaker: Speaker }
  | { kind: "merge"; source: Speaker; target: Speaker }
  | { kind: "split"; speaker: Speaker; voice: Voice };

export function SpeakersPanel() {
  const speakers = useAppState((s) => s.speakers);
  const dispatch = useDispatch();
  const [pending, setPending] = useState<Pending | null>(null);
  const [query, setQuery] = useState("");
  const [openVoice, setOpenVoice] = useState<string | null>(null);
  const closeDrawer = useCallback(() => setOpenVoice(null), []);
  // Looked up by voice, so the page follows a speaker that is merged into another one.
  const open = openVoice ? speakers.find((s) => s.voices.some((v) => v.id === openVoice)) : undefined;

  // The server sends speakers in the order they last spoke, newest first.
  const shown = speakers.filter((s) => matchesSpeaker(s, query));

  const refresh = async () => {
    try {
      dispatch({ type: "speakers", speakers: await api.speakers() });
    } catch {
      /* toast */
    }
  };

  const confirm = async () => {
    const p = pending;
    setPending(null);
    if (!p) return;
    try {
      if (p.kind === "forget") {
        await api.forgetSpeaker(p.speaker.id);
        dispatch({ type: "toast", level: "info", message: `Forgot ${p.speaker.display_name}` });
      } else if (p.kind === "split") {
        const updated = await api.splitSpeaker(p.voice.id);
        dispatch({ type: "speakers", speakers: updated });
        // Stay on the speaker the voice was taken from, whose id changes when its own voice is split out.
        const rest = p.speaker.voices.find((v) => v.id !== p.voice.id);
        setOpenVoice(rest?.id ?? null);
        const split = updated.find((s) => s.id === p.voice.id);
        dispatch({
          type: "toast",
          level: "info",
          message: `Split ${split?.display_name ?? p.voice.id.slice(0, 8)} out of ${p.speaker.display_name}`,
        });
        return;
      } else {
        await api.mergeSpeakers(p.source.id, p.target.id);
        dispatch({
          type: "toast",
          level: "info",
          message: `Merged ${p.source.display_name} into ${p.target.display_name}`,
        });
      }
      await refresh();
    } catch {
      /* toast */
    }
  };

  if (speakers.length === 0) {
    return (
      <div className="empty">
        No speakers yet. With the Fluid engine, voices are enrolled automatically; name them here once they appear.
      </div>
    );
  }

  return (
    <div className="speakers">
      <p className="muted small">
        Listen to a sample, then name the speaker. Naming or merging corrects past transcripts.
      </p>
      <input
        type="search"
        className="input speaker-search"
        value={query}
        placeholder="Search speakers"
        aria-label="Search speakers by name or ID"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && setQuery("")}
        data-testid="speaker-search"
      />
      {shown.length === 0 && <div className="empty">No speaker matches “{query.trim()}”.</div>}
      <ul className="speaker-list">
        {shown.map((sp) => (
          <SpeakerRow
            key={sp.id}
            speaker={sp}
            others={speakers}
            onOpen={() => setOpenVoice(sp.id)}
            onForget={() => setPending({ kind: "forget", speaker: sp })}
            onMerge={(target) => setPending({ kind: "merge", source: sp, target })}
            onRenamed={refresh}
          />
        ))}
      </ul>
      {open && (
        <SpeakerDrawer
          speaker={open}
          others={speakers.filter((s) => s.id !== open.id)}
          onClose={closeDrawer}
          onRenamed={refresh}
          onMerge={(source) => setPending({ kind: "merge", source, target: open })}
          onSplit={(voice) => setPending({ kind: "split", speaker: open, voice })}
          onForget={() => setPending({ kind: "forget", speaker: open })}
        />
      )}
      {pending?.kind === "split" && (
        <ConfirmDialog
          title="Split out this voice?"
          body={
            <>
              Voice <strong>{pending.voice.id.slice(0, 8)}</strong> becomes a separate speaker again. Transcript lines it
              spoke are re-labelled; <strong>{pending.speaker.display_name}</strong> keeps the other voices.
            </>
          }
          confirmLabel="Split out"
          onConfirm={confirm}
          onCancel={() => setPending(null)}
        />
      )}
      {pending?.kind === "forget" && (
        <ConfirmDialog
          title={`Forget ${pending.speaker.display_name}?`}
          body={`${
            pending.speaker.voices.length > 1
              ? `All ${pending.speaker.voices.length} voice profiles and samples are`
              : "The voice profile and sample are"
          } deleted. Past transcripts keep their text, and the voice will be enrolled again as a new unknown speaker if heard.`}
          confirmLabel="Forget speaker"
          danger
          onConfirm={confirm}
          onCancel={() => setPending(null)}
        />
      )}
      {pending?.kind === "merge" && (
        <ConfirmDialog
          title="Merge speakers?"
          body={
            <>
              <strong>{pending.source.display_name}</strong> will be merged into{" "}
              <strong>{pending.target.display_name}</strong>. Transcripts that mention the first will be re-labelled.
              You can split the voices again on the speaker’s page.
            </>
          }
          confirmLabel="Merge"
          onConfirm={confirm}
          onCancel={() => setPending(null)}
        />
      )}
    </div>
  );
}

/** Matches part of a name (also the former name of a merged voice) or the start of a voice ID. */
export function matchesSpeaker(speaker: Speaker, query: string): boolean {
  const q = query.trim().toLowerCase();
  return (
    !q ||
    speaker.display_name.toLowerCase().includes(q) ||
    speaker.voices.some((v) => v.id.toLowerCase().startsWith(q) || (v.name ?? "").toLowerCase().includes(q))
  );
}

const SpeakerRow = memo(function SpeakerRow({
  speaker,
  others,
  onOpen,
  onForget,
  onMerge,
  onRenamed,
}: {
  speaker: Speaker;
  others: Speaker[];
  onOpen: () => void;
  onForget: () => void;
  onMerge: (target: Speaker) => void;
  onRenamed: () => void;
}) {
  const [mergeTarget, setMergeTarget] = useState("");

  return (
    <li className={`speaker-row${speaker.name ? "" : " speaker-unnamed"}`} data-testid="speaker-row" data-speaker-id={speaker.id}>
      <div className="speaker-top">
        <SamplePlayer voice={speaker} label={speaker.display_name} />
        <div className="speaker-id">
          <button className="speaker-name speaker-open" onClick={onOpen} title="Manage this speaker’s voices" data-testid="speaker-open">
            {speaker.display_name}
          </button>
          <div className="muted small">
            {speaker.has_sample ? `${speaker.sample_seconds.toFixed(1)} s sample · ` : ""}
            {speaker.last_spoken_at
              ? `last spoke ${fmtDateTime(speaker.last_spoken_at)}`
              : `first heard ${fmtDateTime(firstHeard(speaker))}`}
          </div>
        </div>
        <span className="spacer" />
        <button className="btn btn-sm btn-ghost" onClick={onOpen}>
          {speaker.voices.length > 1 ? `${speaker.voices.length} voices` : "Details"}
        </button>
      </div>
      <SpeakerNameForm speaker={speaker} onRenamed={onRenamed} />
      <div className="speaker-actions">
        <select
          className="select-inline"
          value={mergeTarget}
          onChange={(e) => setMergeTarget(e.target.value)}
          aria-label="Merge into"
        >
          <option value="">Merge into…</option>
          {others
            .filter((o) => o.id !== speaker.id)
            .map((o) => (
              <option key={o.id} value={o.id}>
                {o.display_name}
              </option>
            ))}
        </select>
        <button
          className="btn btn-sm btn-ghost"
          disabled={!mergeTarget}
          onClick={() => {
            const target = others.find((o) => o.id === mergeTarget);
            if (target) onMerge(target);
            setMergeTarget("");
          }}
        >
          Merge
        </button>
        <span className="spacer" />
        <button className="btn btn-sm btn-ghost btn-danger-text" onClick={onForget} data-testid="speaker-forget">
          Forget
        </button>
      </div>
    </li>
  );
});
