import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { fmtDate, fmtRange } from "../lib/format";
import { groupMeetings, orphanSegments } from "../lib/grouping";
import { useAppState, useAppStateList, useDispatch, useStore } from "../state/store";
import type { Meeting } from "../types";
import { ConfirmDialog } from "./ConfirmDialog";
import { MeetingCard } from "./MeetingCard";

export function MeetingsTimeline({ onOpen }: { onOpen: (id: string) => void }) {
  const meetings = useAppState((s) => s.meetings);
  // Only segments without a loaded meeting affect grouping; per-second line_count updates do not.
  const orphans = useAppStateList((s) => orphanSegments(s.meetings, s.segments));
  const exhausted = useAppState((s) => s.olderExhausted);
  const hasSnapshot = useAppState((s) => s.hasSnapshot);
  const store = useStore();
  const dispatch = useDispatch();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [emptyOnly, setEmptyOnly] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const emptyIds = useMemo(() => Object.values(meetings).filter((m) => m.tag === "empty").map((m) => m.id), [meetings]);
  const groups = useMemo(
    () =>
      emptyOnly
        ? groupMeetings(Object.fromEntries(emptyIds.map((id) => [id, meetings[id]])), [])
        : groupMeetings(meetings, orphans),
    [meetings, orphans, emptyOnly, emptyIds],
  );
  // Back to the full list once the last empty meeting is gone.
  useEffect(() => {
    if (emptyIds.length === 0) setEmptyOnly(false);
  }, [emptyIds.length]);

  // Drop selections for meetings that no longer exist (merged away, removed).
  // With the filter on, only visible meetings count, so nothing hidden can be deleted.
  const liveSelected = selected.filter((id) => id in meetings && (!emptyOnly || meetings[id].tag === "empty"));

  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => (on ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));
  }, []);

  const merge = async () => {
    if (liveSelected.length < 2) return;
    setBusy(true);
    try {
      const merged = await api.mergeMeetings(liveSelected);
      dispatch({ type: "meetings_replaced", removed: liveSelected.filter((id) => id !== merged.id), meetings: [merged] });
      dispatch({ type: "toast", level: "info", message: `Merged ${liveSelected.length} meetings into “${merged.title}”` });
      setSelected([]);
    } catch {
      /* toast already shown */
    } finally {
      setBusy(false);
    }
  };

  const removeSelected = async () => {
    setConfirming(false);
    setBusy(true);
    let deleted = 0;
    for (const id of liveSelected) {
      const segmentIds = meetings[id].segment_ids;
      try {
        await api.deleteMeeting(id);
      } catch {
        continue; // toast already shown; the meeting stays selected
      }
      deleted += 1;
      dispatch({ type: "meeting_removed", id });
      for (const segmentId of segmentIds) dispatch({ type: "segment_removed", id: segmentId });
    }
    if (deleted) {
      dispatch({ type: "toast", level: "info", message: `Deleted ${deleted} ${deleted === 1 ? "meeting" : "meetings"}` });
    }
    setBusy(false);
  };

  const loadOlder = async () => {
    const segs = Object.values(store.getState().segments);
    if (segs.length === 0) return;
    const oldest = segs.reduce((a, b) => (Date.parse(a.started_at) <= Date.parse(b.started_at) ? a : b));
    setLoadingOlder(true);
    try {
      // The server returns the older page together with the meetings it references.
      const page = await api.segmentsBefore(oldest.id, 50);
      dispatch({ type: "segments_loaded", segments: page.segments, exhausted: page.segments.length < 50 });
      if (page.meetings.length) dispatch({ type: "meetings_loaded", meetings: page.meetings });
    } catch {
      /* toast already shown */
    } finally {
      setLoadingOlder(false);
    }
  };

  const total = groups.reduce((n, g) => n + g.meetings.length, 0);

  return (
    <div className="panel meetings-panel">
      <div className="panel-head">
        <h2>Meetings</h2>
        <div className="panel-actions">
          {emptyIds.length > 0 && (
            <button
              className="btn btn-sm"
              data-testid="empty-filter"
              aria-pressed={emptyOnly}
              onClick={() => {
                setEmptyOnly(!emptyOnly);
                setSelected([]);
              }}
              title="Show only meetings with no speech or nothing meaningful in the transcript"
            >
              Empty ({emptyIds.length})
            </button>
          )}
          {emptyOnly && liveSelected.length < emptyIds.length && (
            <button className="btn btn-ghost btn-sm" data-testid="select-empty" onClick={() => setSelected(emptyIds)}>
              Select all
            </button>
          )}
          {liveSelected.length > 0 && (
            <button className="btn btn-ghost btn-sm" onClick={() => setSelected([])}>
              Clear ({liveSelected.length})
            </button>
          )}
          {liveSelected.length > 0 && (
            <button
              className="btn btn-ghost btn-sm btn-danger-text"
              data-testid="delete-selected-btn"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Delete selected ({liveSelected.length})
            </button>
          )}
          <button
            className="btn btn-sm"
            data-testid="merge-btn"
            disabled={liveSelected.length < 2 || busy}
            onClick={merge}
            title={liveSelected.length < 2 ? "Select two or more meetings to merge" : "Merge the selected meetings"}
          >
            Merge selected{liveSelected.length >= 2 ? ` (${liveSelected.length})` : ""}
          </button>
        </div>
      </div>
      <div className="meetings-scroll">
        {total === 0 ? (
          <div className="empty">{hasSnapshot ? "No meetings yet. Recorded segments appear here." : "Loading…"}</div>
        ) : (
          groups.map((g) => (
            <section key={g.key} className="day">
              <h3 className="day-head">
                <span>
                  {g.label}
                  <span className="muted small"> · {g.meetings.length} {g.meetings.length === 1 ? "meeting" : "meetings"}</span>
                </span>
                {g.key !== "unknown" && (
                  <a
                    className="btn btn-ghost btn-sm day-export"
                    href={api.exportDayUrl(g.key)}
                    download={`voice-notes-${g.key}.md`}
                    data-testid="export-day"
                    title="Download this day's meeting notes as Markdown"
                  >
                    Export notes
                  </a>
                )}
              </h3>
              <div className="cards">
                {g.meetings.map((m) => (
                  <MeetingCardConnected
                    key={m.id}
                    meeting={m}
                    selected={liveSelected.includes(m.id)}
                    onToggle={toggle}
                    onOpen={onOpen}
                  />
                ))}
              </div>
            </section>
          ))
        )}
        {total > 0 && (
          <div className="load-older">
            {exhausted ? (
              <span className="muted small">No older segments.</span>
            ) : (
              <button className="btn btn-ghost btn-sm" onClick={loadOlder} disabled={loadingOlder} data-testid="load-older">
                {loadingOlder ? "Loading…" : "Load older"}
              </button>
            )}
          </div>
        )}
      </div>
      {confirming && liveSelected.length > 0 && (
        <ConfirmDialog
          title={liveSelected.length === 1 ? "Delete this meeting?" : `Delete ${liveSelected.length} meetings?`}
          body={
            <>
              They disappear from the app. The files are moved to the <code>trash</code> folder in the data directory, so
              they can be restored by hand.
              <ul className="delete-list">
                {liveSelected.map((id) => (
                  <li key={id}>
                    {meetings[id].title}{" "}
                    <span className="muted small">
                      {fmtDate(meetings[id].started_at)} · {fmtRange(meetings[id].started_at, meetings[id].ended_at)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          }
          confirmLabel={liveSelected.length === 1 ? "Delete meeting" : `Delete ${liveSelected.length} meetings`}
          danger
          onConfirm={removeSelected}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

/** Resolves the meeting's segments from the store so the card re-renders only when they change. */
const MeetingCardConnected = memo(function MeetingCardConnected(props: {
  meeting: Meeting;
  selected: boolean;
  onToggle: (id: string, on: boolean) => void;
  onOpen: (id: string) => void;
}) {
  // Select just this meeting's segments, so an update to another meeting's segment skips this card.
  const segs = useAppStateList((s) => props.meeting.segment_ids.map((id) => s.segments[id] ?? id));
  return <MeetingCard {...props} segments={segs} />;
});
