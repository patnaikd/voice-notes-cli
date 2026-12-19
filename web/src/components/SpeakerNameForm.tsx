import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { Speaker } from "../types";

export function SpeakerNameForm({ speaker, onRenamed }: { speaker: Speaker; onRenamed: () => void }) {
  const [name, setName] = useState(speaker.name ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => setName(speaker.name ?? ""), [speaker.id, speaker.name]);

  const dirty = name.trim() !== (speaker.name ?? "") && name.trim().length > 0;
  const save = async () => {
    if (!dirty) return;
    setSaving(true);
    try {
      await api.nameSpeaker(speaker.id, name.trim());
      onRenamed();
    } catch {
      /* toast */
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="speaker-name-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        className="input"
        value={name}
        placeholder="Name this speaker"
        aria-label={`Name for ${speaker.display_name}`}
        onChange={(e) => setName(e.target.value)}
        data-testid="speaker-name-input"
      />
      <button className="btn btn-sm btn-primary" type="submit" disabled={!dirty || saving} data-testid="speaker-save">
        {saving ? "Saving…" : "Save"}
      </button>
    </form>
  );
}
