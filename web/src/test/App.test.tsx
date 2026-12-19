import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { createStore } from "../state/store";
import { line, meeting, seg, snapshot, speaker, voice } from "./fixtures";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (url: string) => {
    if (url === "/api/devices") return jsonResponse({ microphones: [{ name: "Built-in", uid: "b", default: true }], outputs: [] });
    if (url === "/api/meetings/merge") return jsonResponse({ detail: "Meetings overlap" }, 409);
    return jsonResponse({ detail: "not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWith(over = {}) {
  const store = createStore();
  render(<App store={store} connect={false} />);
  act(() => {
    store.dispatch({ type: "snapshot", ...snapshot(over) });
    store.dispatch({ type: "conn", status: "live" });
  });
  return store;
}

describe("App", () => {
  it("renders the recorder bar, live lines and meeting cards from a snapshot", async () => {
    const store = renderWith({
      recorder: {
        ...snapshot().recorder,
        state: "recording",
        segment_id: "s2",
        segment_started_at: "2026-11-25T15:00:00-08:00",
        next_boundary_at: "2026-11-25T15:30:00-08:00",
      },
      segments: [
        seg("s2", { status: "recording", ended_at: null, meeting_id: "m1", started_at: "2026-11-25T15:00:00-08:00" }),
        seg("s1", {
          meeting_id: "m1",
          continuation: null,
        }),
      ],
      meetings: [meeting("m1", { segment_ids: ["s1", "s2"], merged_by: "auto", auto_merge_reason: "Same topic" })],
      live: { segment_id: "s2", lines: [line("a", { segment_id: "s2", speaker: "Alice", text: "Hello there" })] },
    });

    expect(screen.getByTestId("recorder-state").textContent).toBe("Recording");
    expect(screen.getByTestId("conn-status").dataset.status).toBe("live");
    expect((screen.getByTestId("start-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("stop-btn") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("split-btn") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId("level-mic")).toBeTruthy();
    expect(screen.getByTestId("level-system")).toBeTruthy();
    expect(screen.getAllByTestId("live-line")).toHaveLength(1);
    expect(screen.getByText("Hello there")).toBeTruthy();

    const card = screen.getByTestId("meeting-card");
    expect(within(card).getAllByTestId("segment-chip")).toHaveLength(2);
    expect(within(card).getByTestId("split-meeting-btn")).toBeTruthy();
    expect(within(card).getByTestId("notes-status").textContent).toBe("Notes ready");

    act(() => store.dispatch({ type: "partial", source: "mic", text: "typing", speaker: null }));
    expect(screen.getByTestId("partial-mic").textContent).toContain("typing");
    act(() =>
      store.dispatch({ type: "line", line: line("a", { segment_id: "s2", speaker: "Alice", text: "Hello there, revised" }) }),
    );
    expect(screen.getByTestId("partial-mic").textContent).toBe("");
    expect(screen.getAllByTestId("live-line")).toHaveLength(1);
    expect(screen.getByText("Hello there, revised")).toBeTruthy();

    act(() => store.dispatch({ type: "meeting_removed", id: "m1" }));
    // Segments still reference m1, so a placeholder card remains until the server sends the new meeting.
    expect(screen.getByTestId("meeting-card").textContent).toContain("Loading…");
  });

  it("enables merge with two selections and surfaces API errors as a toast", async () => {
    renderWith({
      segments: [seg("s1", { meeting_id: "m1" }), seg("s2", { meeting_id: "m2", started_at: "2026-11-25T15:00:00-08:00" })],
      meetings: [meeting("m1", { segment_ids: ["s1"] }), meeting("m2", { segment_ids: ["s2"], started_at: "2026-11-25T15:00:00-08:00" })],
    });
    const merge = screen.getByTestId("merge-btn") as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    const boxes = screen.getAllByTestId("meeting-select");
    fireEvent.click(boxes[0]);
    fireEvent.click(boxes[1]);
    expect(merge.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(merge);
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/meetings/merge", expect.objectContaining({ method: "POST" }));
    expect((await screen.findByTestId("toast")).textContent).toContain("Meetings overlap");
  });

  it("shows health warnings and the reconnecting state", () => {
    const store = renderWith({
      health: { ...snapshot().health, warnings: ["Server memory above 1024 MB"], errors_last_hour: 2 },
    });
    const panel = screen.getByTestId("health-panel");
    expect(within(panel).getByText("Server memory above 1024 MB")).toBeTruthy();
    act(() => store.dispatch({ type: "conn", status: "reconnecting" }));
    expect(screen.getByTestId("conn-status").textContent).toContain("Reconnecting");
  });
  it("loads older segments with the meetings the server returns alongside them", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/segments?before=s2"))
        return jsonResponse({ segments: [seg("s1", { meeting_id: "m1" })], meetings: [meeting("m1", { title: "Older one", segment_ids: ["s1"] })] });
      return jsonResponse({ detail: "not found" }, 404);
    });
    // A full snapshot page (200 segments) means older ones may exist.
    const recent = Array.from({ length: 199 }, (_, i) =>
      seg(`r${i}`, { meeting_id: "m2", started_at: `2026-11-26T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00-08:00` }),
    );
    renderWith({
      segments: [...recent, seg("s2", { meeting_id: "m2", started_at: "2026-11-25T15:00:00-08:00" })],
      meetings: [meeting("m2", { segment_ids: ["s2", ...recent.map((r) => r.id)], started_at: "2026-11-25T15:00:00-08:00" })],
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Load older"));
    });
    expect(await screen.findByText("Older one")).toBeTruthy();
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(2);
    expect(screen.getByText("No older segments.")).toBeTruthy();
  });

  it("relabels live lines when a speaker is named", () => {
    const uuid = "3f2a91c4-0000-4000-8000-000000000001";
    const store = renderWith({
      live: { segment_id: "s1", lines: [line("a", { source: "system", speaker: "3f2a91c4", speaker_uuid: uuid })] },
    });
    expect(screen.getByTestId("live-line").textContent).toContain("3f2a91c4");
    act(() =>
      store.dispatch({
        type: "speakers",
        speakers: [speaker(uuid, { name: "Alice" })],
      }),
    );
    expect(screen.getByTestId("live-line").textContent).toContain("Alice");
  });

  it("lists speakers in the server's order and filters them by name or ID", () => {
    const ids = ["cccccccc", "aaaaaaaa", "bbbbbbbb"].map((s) => `${s}-0000-4000-8000-000000000001`);
    renderWith({
      speakers: [
        speaker(ids[0], { name: "Zoe", last_spoken_at: "2026-11-25T12:00:00-08:00" }),
        speaker(ids[1]),
        speaker(ids[2], { name: "Bob" }, [voice("dddddddd-0000-4000-8000-000000000001", { name: "Robert" })]),
      ],
    });
    fireEvent.click(screen.getByTestId("tab-speakers"));
    const shown = () => screen.queryAllByTestId("speaker-row").map((r) => r.dataset.speakerId);
    expect(shown()).toEqual(ids);
    expect(screen.getAllByTestId("speaker-row")[0].textContent).toContain("last spoke");
    const search = screen.getByTestId("speaker-search");
    for (const [query, expected] of [[" zo", ids[0]], ["AAAA", ids[1]], ["robert", ids[2]], ["dddd", ids[2]]] as const) {
      fireEvent.change(search, { target: { value: query } });
      expect(shown()).toEqual([expected]);
    }
    fireEvent.change(search, { target: { value: "nobody" } });
    expect(screen.getByText("No speaker matches “nobody”.")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(shown()).toEqual(ids);
  });

  it("splits a merged voice out on the speaker's page and stays on the speaker", async () => {
    const own = "aaaaaaaa-0000-4000-8000-000000000001";
    const merged = "bbbbbbbb-0000-4000-8000-000000000002";
    const after = [speaker(merged, { name: "Alice" }), speaker(own)];
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/speakers/split" ? jsonResponse(after) : jsonResponse({ detail: "not found" }, 404),
    );
    renderWith({ speakers: [speaker(own, { name: "Alice" }, [voice(merged, { name: "Al", has_profile: false })])] });
    fireEvent.click(screen.getByTestId("tab-speakers"));
    expect(screen.getByText("2 voices")).toBeTruthy();
    fireEvent.click(screen.getByTestId("speaker-open"));
    const drawer = screen.getByTestId("speaker-drawer");
    const rows = within(drawer).getAllByTestId("voice-row");
    expect(rows.map((r) => r.dataset.voiceId)).toEqual([own, merged]);
    expect(rows[1].textContent).toContain("was “Al”");
    expect(rows[1].textContent).toContain("Merged before voices were kept");
    // Splitting the voice behind the speaker's id: the page follows the remaining voice, which keeps the name.
    fireEvent.click(within(rows[0]).getByTestId("split-voice-btn"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-btn"));
    });
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/speakers/split")!;
    expect(JSON.parse(call[1].body)).toEqual({ voice: own });
    expect(within(screen.getByTestId("speaker-drawer")).getByRole("heading", { level: 2 }).textContent).toBe("Alice");
    expect(screen.getAllByTestId("voice-row").map((r) => r.dataset.voiceId)).toEqual([merged]);
    expect(screen.queryByTestId("split-voice-btn")).toBeNull();
  });

  it("collapses the side panel into a rail and remembers it", () => {
    window.localStorage.clear();
    renderWith();
    expect(screen.getByTestId("tab-health")).toBeTruthy();
    fireEvent.click(screen.getByTestId("side-toggle"));
    expect(screen.getByTestId("side-rail")).toBeTruthy();
    expect(screen.queryByTestId("tab-health")).toBeNull();
    expect(window.localStorage.getItem("voice-notes.side-collapsed")).toBe("1");
    fireEvent.click(screen.getByTestId("side-toggle"));
    expect(screen.getByTestId("tab-health")).toBeTruthy();
    expect(window.localStorage.getItem("voice-notes.side-collapsed")).toBe("0");
  });

  it("deletes a meeting after confirmation and marks outdated notes", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/meetings/m1" && init?.method === "DELETE") return jsonResponse({ deleted: "m1", trash: "/x" });
      return jsonResponse({ detail: "not found" }, 404);
    });
    renderWith({
      segments: [seg("s1", { meeting_id: "m1" }), seg("s2", { meeting_id: "m2", started_at: "2026-11-25T16:00:00-08:00" })],
      meetings: [
        meeting("m1", { segment_ids: ["s1"], title: "Standup" }),
        meeting("m2", { segment_ids: ["s2"], title: "Review", notes_status: "done", notes_stale: true }),
      ],
    });
    const review = screen.getAllByTestId("meeting-card").find((c) => c.textContent?.includes("Review"))!;
    expect(within(review).getByTestId("notes-status").textContent).toBe("Notes outdated");
    const standup = screen.getAllByTestId("meeting-card").find((c) => c.textContent?.includes("Standup"))!;
    fireEvent.click(within(standup).getByTestId("delete-meeting-btn"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-btn"));
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/meetings/m1", expect.objectContaining({ method: "DELETE" }));
    expect(screen.getAllByTestId("meeting-card").map((c) => c.textContent)).toEqual([expect.stringContaining("Review")]);
  });

  it.each([
    ["confirm-btn", true],
    ["confirm-alternative", false],
  ])("splits a meeting at a transcript line and asks about the notes (%s)", async (button, regenerate) => {
    const lines = [line("a", { text: "Morning everyone" }), line("b", { text: "Next topic", wall: "2026-11-25T14:10:00-08:00" })];
    const m1 = meeting("m1", { segment_ids: ["s1"], title: "Standup" });
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/meetings/m1") return jsonResponse({ meeting: m1, segments: [seg("s1")], transcript_md: "", notes_md: null });
      if (url === "/api/segments/s1") return jsonResponse({ segment: seg("s1"), lines, transcript_md: "" });
      if (url === "/api/meetings/m1/split")
        return jsonResponse([m1, meeting("m2", { segment_ids: ["s2"], title: "Meeting 14:10", notes_status: "none" })]);
      return jsonResponse({ detail: "not found" }, 404);
    });
    renderWith({ segments: [seg("s1")], meetings: [m1] });
    fireEvent.click(screen.getByText("Open"));
    fireEvent.click(screen.getByTestId("tab-transcript"));
    const buttons = (await screen.findAllByTestId("split-line-btn")) as HTMLButtonElement[];
    expect(buttons.map((b) => b.disabled)).toEqual([true, false]);
    fireEvent.click(buttons[1]);
    await act(async () => {
      fireEvent.click(screen.getByTestId(button));
    });
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/meetings/m1/split")!;
    expect(JSON.parse(call[1].body)).toEqual({ at: { segment_id: "s1", source: "mic", id: "b" }, regenerate_notes: regenerate });
    expect((await screen.findByTestId("toast")).textContent).toContain("“Meeting 14:10” is now a separate meeting");
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(2);
  });

  it("filters empty meetings and deletes the selected ones together", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      init?.method === "DELETE"
        ? jsonResponse({ deleted: url.split("/").pop(), trash: "/x" })
        : jsonResponse({ detail: "not found" }, 404),
    );
    renderWith({
      segments: ["1", "2", "3", "4"].map((n) => seg(`s${n}`, { meeting_id: `m${n}` })),
      meetings: [
        meeting("m1", { segment_ids: ["s1"], title: "Budget review" }),
        meeting("m2", { segment_ids: ["s2"], title: "Noise A", tag: "empty" }),
        meeting("m3", { segment_ids: ["s3"], title: "Noise B", tag: "empty" }),
        meeting("m4", { segment_ids: ["s4"], title: "Keep me", tag: "empty" }),
      ],
    });
    expect(screen.getAllByTestId("empty-badge")).toHaveLength(3);
    // A meeting selected before filtering must not be deleted while it is hidden.
    fireEvent.click(screen.getByLabelText("Select Budget review"));
    fireEvent.click(screen.getByTestId("empty-filter"));
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(3);
    expect(screen.queryByTestId("delete-selected-btn")).toBeNull();
    fireEvent.click(screen.getByTestId("select-empty"));
    fireEvent.click(screen.getByLabelText("Select Keep me"));
    fireEvent.click(screen.getByTestId("delete-selected-btn"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-btn"));
    });
    const deleted = fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);
    expect(deleted.sort()).toEqual(["/api/meetings/m2", "/api/meetings/m3"]);
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(1);
    expect(screen.getByText("Keep me")).toBeTruthy();
    fireEvent.click(screen.getByTestId("empty-filter"));
    expect(screen.getAllByTestId("meeting-card")).toHaveLength(2);
  });

  it("says the split waits for a pause once the boundary has passed", () => {
    const at = (ms: number) => ({
      recorder: {
        ...snapshot().recorder,
        state: "recording",
        segment_started_at: "2026-11-25T15:00:00-08:00",
        next_boundary_at: new Date(Date.now() + ms).toISOString(),
      },
    });
    const store = renderWith(at(60_000));
    expect(screen.getByText("· next in")).toBeTruthy();
    act(() => store.dispatch({ type: "snapshot", ...snapshot(at(-5_000) as object) }));
    expect(screen.getByTestId("segment-countdown").textContent).toContain("splits at the next pause");
  });

  it("offers a Markdown export for each day of meetings", () => {
    renderWith({
      segments: [seg("s1", { meeting_id: "m1", started_at: "2026-11-24T09:00:00-08:00" })],
      meetings: [meeting("m1", { segment_ids: ["s1"], started_at: "2026-11-24T09:00:00-08:00" })],
    });
    const link = screen.getByTestId("export-day") as HTMLAnchorElement;
    const key = link.getAttribute("download")!.match(/voice-notes-(\d{4}-\d{2}-\d{2})\.md/)![1];
    expect(link.getAttribute("href")).toBe(`/api/export/day/${key}`);
  });
});
