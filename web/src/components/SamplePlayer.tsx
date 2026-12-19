import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { useDispatch } from "../state/store";
import type { Voice } from "../types";

/** The sample being played; starting another one stops it. */
let current: HTMLAudioElement | null = null;

export function SamplePlayer({ voice, label }: { voice: Voice; label: string }) {
  const dispatch = useDispatch();
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);

  // Audio keeps playing after its element leaves the page, so stop it explicitly.
  useEffect(() => {
    const audio = audioRef.current;
    return () => audio?.pause();
  }, [voice.has_sample]);

  const toggle = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      return;
    }
    if (current !== audio) current?.pause();
    current = audio;
    audio.currentTime = 0;
    audio.play().catch((error: Error) => {
      setPlaying(false);
      if (error.name === "AbortError") return; // paused before it started
      dispatch({ type: "toast", level: "error", message: `Could not play sample for ${label}` });
    });
  };

  return (
    <>
      <button
        className="icon-btn play-btn"
        disabled={!voice.has_sample}
        onClick={toggle}
        aria-label={playing ? "Stop sample" : `Play sample of ${label}`}
        title={voice.has_sample ? `${voice.sample_seconds.toFixed(1)} s sample` : "No sample saved"}
        data-testid="speaker-play"
      >
        {playing ? "■" : "▶"}
      </button>
      {voice.has_sample && (
        <audio
          ref={audioRef}
          preload="none"
          src={api.speakerSampleUrl(voice.id)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
        />
      )}
    </>
  );
}
