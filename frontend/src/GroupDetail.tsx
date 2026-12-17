import React from "react";
import { apiRequest, ApiError } from "./api";
import { SampleBadge } from "./FirstRun";
import { exactDate, FollowUp, relativeDate } from "./Inbox";

type Event = {
  id: string;
  event_type: string;
  agent_reported: Record<string, unknown>;
  submitted_correction?: Record<string, unknown>;
  system: Record<string, unknown> & { received_at: string };
  tags: {
    slug: string;
    name: string;
    from_default: boolean;
    from_submission: boolean;
    from_admin: boolean;
  }[];
  match?: { method: "initial" | "exact" | "semantic" | "manual_merge" | "manual_split"; triggered_reopen: boolean };
  semantic?: { outcome: string; confidence?: number | null; reason?: string | null; error_category?: string | null } | null;
};
type Group = React.ComponentProps<typeof FollowUp>["group"] & {
  id: string;
  occurrence_count: number;
  representative: { event_id: string; question: string };
  project: { id: string; name: string; is_sample?: boolean };
  event_type: string;
  notes: { id: string; body: string; created_at: string }[];
  tags: { slug: string; name: string }[];
};
type MergeSource = { id: string; representative: { question_excerpt?: string; question?: string }; occurrence_count: number };
type Delivery = {
  id: string;
  event_id: string;
  status: string;
  attempt_count: number;
  destination_id: string;
  last_error_message?: string | null;
};
type HistoryItem = { id: string; action: string; created_at: string; actor_type?: string; from_status?: string | null; to_status?: string | null; details?: Record<string, unknown> };
type DeliveryPage = { items: Delivery[]; next_cursor: string | null };
const statusLabels: Record<string, string> = { open: "Open", in_progress: "In progress", resolved: "Resolved", dismissed: "Dismissed" };
export function historyActionSentence(item: HistoryItem): string {
  const count = (value: unknown) => typeof value === "number" ? value : 0;
  const plural = (value: number, singular: string, pluralForm = `${singular}s`) => `${value} ${value === 1 ? singular : pluralForm}`;
  if (item.action === "status_changed") {
    if (item.actor_type === "system" && item.from_status === "resolved" && item.to_status === "open") return "Reopened by a new report";
    if (item.to_status === "resolved") return "Marked resolved";
    if (item.from_status && item.to_status) return `Moved from ${statusLabels[item.from_status] ?? item.from_status} to ${statusLabels[item.to_status] ?? item.to_status}`;
    return item.action;
  }
  if (item.action === "created") return "Group created";
  if (item.action === "note_added") return "Note added";
  if (item.action === "merged") {
    const groups = Array.isArray(item.details?.source_group_ids) ? item.details.source_group_ids.length : 0;
    return `Merged ${plural(groups, "group")} (${plural(count(item.details?.moved_events), "report")})`;
  }
  if (item.action === "split_out") return `Moved ${plural(count(item.details?.moved_events), "report")} to another group`;
  if (item.action === "split_in") return `Received ${plural(count(item.details?.moved_events), "report")} from another group`;
  if (item.action === "occurrence_added") return "Report added";
  if (item.action === "tags_changed") return "Tags changed";
  if (item.action === "representative_changed") return "Representative changed";
  if (item.action === "note_deleted") return "Note deleted";
  if (item.action === "event_deleted") return "Report deleted";
  return item.action;
}
const traceIds = [["conversation_id", "Conversation ID"], ["source_event_id", "Source event ID"]] as const;
const statuses = ["open", "in_progress", "resolved", "dismissed"];
const matchLabels: Record<string, string> = { initial: "Initial", exact: "Exact match", semantic: "Semantic match", manual_merge: "Merged", manual_split: "Split" };
const stringify = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);
// Occurrences with the same reported text collapse into one card; the rest sit behind a toggle.
// A report that reopened the group keeps its own card so the reopen stays visible.
const sameText = (ev: Event) =>
  JSON.stringify([ev.event_type, ev.agent_reported.question, ev.agent_reported.previous_answer, ev.agent_reported.context, ev.agent_reported.correction ?? ev.submitted_correction, ev.match?.triggered_reopen ? ev.id : false, Object.values(ev.agent_reported).some(Boolean) || ev.submitted_correction ? "reported" : ev.id]);
const safe = (value: unknown) => (
  <pre className="safe-pre safe-text" dir="auto">
    {stringify(value)}
  </pre>
);

// Long answers are clamped in CSS; the toggle appears only when text is actually cut off.
function ClampedText({ text, label }: { text: string; label: string }) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const id = React.useId();
  const [open, setOpen] = React.useState(false);
  const [cut, setCut] = React.useState(false);
  React.useEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const observer = new ResizeObserver(() => setCut(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, text]);
  return <>
    <div id={id} ref={ref} className={open ? undefined : "clamped-text"}>{text}</div>
    {cut && <button type="button" className="text-button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>{open ? "Show less" : label}</button>}
  </>;
}

export function GroupDetail({
  groupId,
  navigate,
}: {
  groupId: string;
  navigate: (url: string) => void;
}) {
  const [group, setGroup] = React.useState<Group | null>(null),
    [events, setEvents] = React.useState<Event[]>([]),
    [history, setHistory] = React.useState<
      HistoryItem[]
    >([]),
    [olderHistory, setOlderHistory] = React.useState(false),
    [deliveries, setDeliveries] = React.useState<Delivery[]>([]),
    [deliveryCursor, setDeliveryCursor] = React.useState<string | null>(null),
    [deliveryLoading, setDeliveryLoading] = React.useState(false),
    [attempts, setAttempts] = React.useState<Record<string, unknown> | null>(
      null,
    ),
    [error, setError] = React.useState(""),
    [loading, setLoading] = React.useState(true),
    [more, setMore] = React.useState<string | null>(null),
    [note, setNote] = React.useState(""),
    [tag, setTag] = React.useState(""),
    [askChange, setAskChange] = React.useState(false),
    [change, setChange] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [deleteNoteId, setDeleteNoteId] = React.useState<string | null>(null);
  const [questionExpanded, setQuestionExpanded] = React.useState(false);
  const [dialog, setDialog] = React.useState<"merge" | "split" | "delete" | null>(null);
  const [sources, setSources] = React.useState<MergeSource[]>([]);
  const [sourceIds, setSourceIds] = React.useState<string[]>([]);
  // Selected groups stay listed even when the search or the 50-row page leaves them out.
  const [pinned, setPinned] = React.useState<MergeSource[]>([]);
  const [mergeQuery, setMergeQuery] = React.useState("");
  const [mergeLoading, setMergeLoading] = React.useState(false);
  const [selection, setSelection] = React.useState<{ groupId: string; ids: string[] }>({ groupId, ids: [] });
  const currentEventIds = new Set(events.map((event) => event.id));
  const selectedEvents = selection.groupId === groupId
    ? selection.ids.filter((id) => currentEventIds.has(id))
    : [];
  const setSelectedEvents = (update: (ids: string[]) => string[]) => {
    setSelection((current) => ({
      groupId,
      ids: update(current.groupId === groupId ? current.ids : []),
    }));
  };
  const [splitRepresentative, setSplitRepresentative] = React.useState("");
  const [deleteEventId, setDeleteEventId] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [moreActions, setMoreActions] = React.useState(false);
  const [shownCopies, setShownCopies] = React.useState<Record<string, boolean>>({});
  const resolveChangeRef = React.useRef<HTMLInputElement | null>(null);
  const [similar, setSimilar] = React.useState<{ group_id:string; question_excerpt:string; score:number }[] | null>(null);
  // A fixed question that came back in other words opens its own group; point the two at each other.
  const [returned, setReturned] = React.useState<{ group_id: string; question_excerpt: string; resolved_at: string | null }[]>([]);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const dialogRef = React.useRef<HTMLElement | null>(null);
  function openDialog(kind: "merge" | "split" | "delete", trigger: HTMLElement, eventId?: string, preselected: string[] = []) {
    triggerRef.current = trigger;
    if (eventId) setDeleteEventId(eventId);
    if (kind === "merge" && group) startMerge(group, preselected);
    setError("");
    setDialog(kind);
  }
  function startMerge(target: Group, preselected: string[]) {
    setSourceIds([]);
    setPinned([]);
    setMergeQuery("");
    setMergeLoading(true);
    // Only select a group the admin can see: it must exist and be mergeable into this one.
    void Promise.all(preselected.filter(id => id !== target.id).map(id => apiRequest<Group>(`admin/groups/${encodeURIComponent(id)}`).catch(() => null))).then(found => {
      const rows = found
        .filter((g): g is Group => g !== null && g.project.id === target.project.id && g.event_type === target.event_type)
        .map(g => ({ id: g.id, representative: { question: g.representative.question }, occurrence_count: g.occurrence_count }));
      setPinned(rows);
      setSourceIds(rows.map(row => row.id));
    });
  }
  function closeDialog() {
    setDialog(null);
    requestAnimationFrame(() => (triggerRef.current ?? document.getElementById("group-title"))?.focus());
  }
  React.useEffect(() => {
    if (dialog) dialogRef.current?.focus();
  }, [dialog]);
  React.useEffect(() => {
    if (dialog !== "merge" || !group) return;
    let active = true;
    const query = new URLSearchParams({ project_id: group.project.id, event_type: group.event_type, limit: "50" });
    if (mergeQuery.trim()) query.set("q", mergeQuery.trim());
    apiRequest<{ items: typeof sources }>(`admin/groups?${query}`).then(page => {
      if (active) setSources(page.items.filter(item => item.id !== groupId));
    }).catch(e => { if (active) setError(e instanceof Error ? e.message : "Could not load compatible groups."); })
      .finally(() => { if (active) setMergeLoading(false); });
    return () => { active = false; };
  }, [dialog, group, groupId, mergeQuery]);
  const reload = React.useCallback(async () => {
    setLoading(true);
    setError("");
    setReturned([]);
    try {
      const [g, e, h, d] = await Promise.all([
        apiRequest<Group>(`admin/groups/${groupId}`),
        apiRequest<{ items: Event[]; next_cursor: string | null }>(
          `admin/groups/${groupId}/events`,
        ),
        apiRequest<{
          items: HistoryItem[];
          next_cursor?: string | null;
        }>(`admin/groups/${groupId}/history`),
        apiRequest<DeliveryPage>(`deliveries?group_id=${groupId}&limit=50`),
      ]);
      setGroup(g);
      setEvents(e.items);
      setMore(e.next_cursor);
      setHistory(h.items);
      setOlderHistory(Boolean(h.next_cursor));
      setDeliveries(d.items);
      setDeliveryCursor(d.next_cursor ?? null);
      if (g.status === "resolved" || g.status === "open") {
        apiRequest<{ items: typeof returned }>(`admin/groups/${groupId}/similar?since_resolved=true`)
          .then(page => setReturned(Array.isArray(page.items) ? page.items : []))
          .catch(() => undefined); // Only a hint: the page works without it.
      }
      // "Review" on a new group's page lands here, on the resolved group, with the merge dialog open.
      const params = new URLSearchParams(window.location.search);
      const mergeFrom = params.get("merge");
      if (mergeFrom) {
        params.delete("merge");
        window.history.replaceState(window.history.state, "", `${window.location.pathname}${params.size ? `?${params}` : ""}`);
        triggerRef.current = null;
        startMerge(g, [mergeFrom]);
        setDialog("merge");
      }
    } catch (x) {
      setError(x instanceof Error ? x.message : "Could not load group.");
    } finally {
      setLoading(false);
    }
  }, [groupId]);
  React.useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) void reload();
    });
    return () => {
      active = false;
    };
  }, [reload]);
  React.useEffect(() => {
    // Focusing the field scrolls it into view and announces its label.
    if (askChange) resolveChangeRef.current?.focus();
  }, [askChange]);
  const highlight = new URLSearchParams(location.search).get("highlight");
  React.useEffect(() => {
    const id = highlight;
    if (id && !loading)
      document
        .getElementById(`event-${id}`)
        ?.scrollIntoView({ block: "center" });
  }, [highlight, loading, events]);
  async function mutate(path: string, method: string, body: unknown) {
    setNotice("");
    try {
      await apiRequest(path, { method, body: JSON.stringify(body) });
      await reload();
      setNotice(`Changes saved · ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save changes.");
      return false;
    }
  }
  async function copyValue(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setNotice(`${label} copied.`); }
    catch { setNotice("Could not copy. Select the text and copy it manually."); }
  }
  async function confirmAction() {
    if (!dialog || saving) return;
    setSaving(true);
    setError("");
    try {
      if (dialog === "merge") {
        await apiRequest(`admin/groups/${groupId}/merge`, { method: "POST", body: JSON.stringify({ source_group_ids: chosen }) });
        closeDialog();
        await reload();
        navigate(`/inbox/groups/${groupId}`);
      } else if (dialog === "split") {
        await apiRequest<{ group_id: string }>(`admin/groups/${groupId}/split`, { method: "POST", body: JSON.stringify({ event_ids: selectedEvents, ...(splitRepresentative ? { representative_event_id: splitRepresentative } : {}) }) }).then(result => {
          closeDialog();
          navigate(`/inbox/groups/${result.group_id}`);
        });
      } else {
        const result = await apiRequest<{ group_deleted: boolean }>(`admin/feedback/${deleteEventId}`, { method: "DELETE" });
        closeDialog();
        if (result.group_deleted) navigate("/inbox");
        else await reload();
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === "feedback_busy") setError("This feedback is being delivered, try again shortly.");
      else setError(e instanceof Error ? e.message : "Could not complete this action.");
    } finally { setSaving(false); }
  }
  if (loading && !group)
    return (
      <main className="dashboard-main">
        <p role="status">Loading group…</p>
      </main>
    );
  if (error && !group)
    return (
      <main className="dashboard-main">
        <div role="alert" className="error-message">
          {error}
          <button className="quiet-button" onClick={() => void reload()}>
            Retry
          </button>
        </div>
      </main>
    );
  if (!group)
    return (
      <main className="dashboard-main">
        <p>Group not found.</p>
        <button className="quiet-button" onClick={() => navigate("/inbox")}>
          Back to inbox
        </button>
      </main>
    );
  const listedSources = [...pinned.filter(row => !sources.some(source => source.id === row.id)), ...sources];
  const chosen = sourceIds.filter(id => listedSources.some(source => source.id === id));
  const clusters = [...events.reduce((map, ev) => map.set(sameText(ev), [...(map.get(sameText(ev)) ?? []), ev]), new Map<string, Event[]>()).values()];
  const historyRuns = history.reduce<HistoryItem[][]>((runs, item) => {
    const last = runs.at(-1);
    if (item.action === "occurrence_added" && last?.[0].action === "occurrence_added") last.push(item);
    else runs.push([item]);
    return runs;
  }, []);
  const occurrence = (ev: Event, copies?: React.ReactNode) => (
    <article className="panel" id={`event-${ev.id}`} key={ev.id}>
      <h3>Report <code>{ev.id}</code></h3>
      {ev.match && <p className="occurrence-match"><span className="badge">{matchLabels[ev.match.method] ?? "Match"}</span>{ev.match.triggered_reopen && <span className="badge active">Reopened this group</span>}</p>}
      {ev.semantic && <dl className="occurrence-summary"><div><dt>Semantic outcome</dt><dd>{ev.semantic.outcome}{ev.semantic.error_category ? ` · ${ev.semantic.error_category}` : ''}</dd></div>{ev.semantic.confidence != null && <div><dt>Confidence</dt><dd>{Math.round(ev.semantic.confidence * 100)}%</dd></div>}{ev.semantic.reason && <div><dt>Model explanation (unverified)</dt><dd>{ev.semantic.reason}</dd></div>}</dl>}
      {group.representative.event_id === ev.id ? <span className="badge active" title="This report supplies the text used as the group title">Representative · group title</span> : <button className="quiet-button" onClick={() => void mutate(`admin/groups/${groupId}`, "PATCH", { representative_event_id: ev.id })}>Make representative</button>}
      <label><input type="checkbox" aria-label={`Select report ${ev.id} for split`} checked={selectedEvents.includes(ev.id)} onChange={e => { const checked = e.target.checked; if (checked) setMoreActions(true); setSelectedEvents(current => checked ? [...current, ev.id] : current.filter(id => id !== ev.id)); }} /> Select for split</label>
      <dl className="occurrence-summary">
        {Boolean(ev.agent_reported.question) && <div className="full-width"><dt>Question</dt><dd>{String(ev.agent_reported.question)}</dd></div>}
        {Boolean(ev.agent_reported.previous_answer) && <div className="full-width"><dt>Bot said</dt><dd><ClampedText text={String(ev.agent_reported.previous_answer)} label="Show full answer" /></dd></div>}
        {Boolean(ev.agent_reported.context) && <div className="full-width"><dt>Context</dt><dd><ClampedText text={String(ev.agent_reported.context)} label="Show full context" /></dd></div>}
        <div><dt>Reported via</dt><dd>{String(ev.system.submitted_via ?? "unknown")}</dd></div>
        {Boolean(ev.system.token_name) && <div><dt>Token</dt><dd>{String(ev.system.token_name)}</dd></div>}
        <div><dt>Reported</dt><dd>{ev.system.received_at ? <time dateTime={ev.system.received_at}>{new Date(ev.system.received_at).toLocaleString()}</time> : "Time unavailable"}</dd></div>
        {Boolean(ev.agent_reported.agent_id) && <div><dt>Agent</dt><dd>{String(ev.agent_reported.agent_id)}</dd></div>}
        {traceIds.map(([field, label]) => Boolean(ev.agent_reported[field]) && <div key={field}><dt>{label}</dt><dd className="trace-id"><code>{String(ev.agent_reported[field])}</code> <button type="button" className="text-button" aria-label={`Copy ${label.toLowerCase()} ${String(ev.agent_reported[field])}`} onClick={() => void copyValue(String(ev.agent_reported[field]), label)}>Copy</button></dd></div>)}
        {ev.event_type === "knowledge_correction" && Boolean(ev.agent_reported.correction ?? ev.submitted_correction) && <div><dt>Submitted correction (unverified)</dt><dd>{stringify(ev.agent_reported.correction ?? ev.submitted_correction)}</dd></div>}
      </dl>
      <details><summary>Technical details</summary><h4>System</h4>{safe(ev.system)}{Boolean(ev.agent_reported.metadata) && Object.keys(ev.agent_reported.metadata as object).length > 0 && <><h4>Metadata</h4>{safe(ev.agent_reported.metadata)}</>}</details>
      <details className="occurrence-more"><summary>More actions</summary><button className="danger-button" aria-label={`Delete report ${ev.id}`} onClick={e => openDialog("delete", e.currentTarget, ev.id)}>Delete report</button></details>
      {copies}
    </article>
  );
  return (
    <main className="dashboard-main">
      <section
        className="dashboard feedback-detail"
        aria-labelledby="group-title"
      >
        <button className="text-button" onClick={() => navigate(`/inbox${window.location.search}`)}>
          ← Group inbox
        </button>
        <div className="dashboard-heading">
          <div>
            <h1 id="group-title" tabIndex={-1} className={questionExpanded ? "group-question expanded" : "group-question"}>
              {group.representative.question || "Untitled feedback group"}
            </h1>
            <button className="text-button" aria-expanded={questionExpanded} onClick={() => setQuestionExpanded(value => !value)}>{questionExpanded ? "Show less" : "Show full question"}</button>
            <div className="group-chips"><span className="scope-chip">{group.project.name} {group.project.is_sample && <SampleBadge />}</span><span className="scope-chip">{group.event_type.replaceAll("_", " ")}</span><span className={`status status-${group.status}`}>{statusLabels[group.status] ?? group.status}</span></div><FollowUp group={group.status === "resolved" ? { ...group, similar_since_resolved: returned.length } : group} />
            {returned.length > 0 && (group.status === "resolved" ? <div className="returned-suggestion">
              <p>{returned.length} new {returned.length === 1 ? "question" : "questions"} since you resolved this might be the same:</p>
              <ul>{returned.map(item => <li key={item.group_id}><q className="safe-text" dir="auto">{item.question_excerpt}</q> <button type="button" className="text-button" aria-label={`Review: ${item.question_excerpt}`} onClick={e => openDialog("merge", e.currentTarget, undefined, [item.group_id])}>Review</button></li>)}</ul>
            </div> : <div className="returned-suggestion">
              <p>Similar to {returned.length === 1 ? "a resolved group" : "resolved groups"}:</p>
              <ul>{returned.map(item => <li key={item.group_id}><q className="safe-text" dir="auto">{item.question_excerpt}</q>{item.resolved_at && <> (resolved <time dateTime={item.resolved_at} title={exactDate(item.resolved_at)}>{relativeDate(item.resolved_at)}</time>)</>} <button type="button" className="text-button" aria-label={`Review: ${item.question_excerpt}`} onClick={() => navigate(`/inbox/groups/${item.group_id}?merge=${groupId}`)}>Review</button></li>)}</ul>
            </div>)}
            <p className="subtle">{group.occurrence_count} {group.occurrence_count === 1 ? "report" : "reports"}</p>
          </div>
        </div>
        {error && (
          <p role="alert" className="error-message">
            {error}
          </p>
        )}
        <div className="group-detail-columns"><aside className="group-detail-triage">
        <section className="panel" aria-labelledby="triage-title">
          <h2 id="triage-title">Triage</h2>
          <p role="status" aria-live="polite" className="inline-status">{notice}</p>
          <fieldset className="status-filter group-status">
            <legend>Status</legend>
            <div className="status-toggles">
              {statuses.map((x) => (
                <button
                  type="button"
                  key={x}
                  aria-pressed={group.status === x}
                  className={`status-toggle${group.status === x ? " is-selected" : ""}`}
                  onClick={() => {
                    if (group.status === x) return;
                    setAskChange(false);
                    void mutate(`admin/groups/${groupId}`, "PATCH", { status: x }).then(saved => { if (saved && x === "resolved") setAskChange(true); });
                  }}
                >
                  {statusLabels[x]}
                </button>
              ))}
            </div>
          </fieldset>
          {askChange && group.status === "resolved" && <form className="resolve-note" onSubmit={e => {
            e.preventDefault();
            void mutate(`admin/groups/${groupId}/notes`, "POST", { body: change.trim(), resolution: true }).then(saved => { if (saved) { setAskChange(false); setChange(""); } });
          }}>
            <label htmlFor="resolve-change">What did you change? (optional)</label>
            <input id="resolve-change" ref={resolveChangeRef} value={change} maxLength={280} onChange={e => setChange(e.target.value)} placeholder="For example: added shipping countries to the FAQ" />
            <div className="action-row"><button className="primary-button" disabled={!change.trim()}>Save note</button><button type="button" className="quiet-button" onClick={() => { setAskChange(false); setChange(""); }}>Skip</button></div>
          </form>}
        </section>
        </aside><div className="group-detail-main">
        <section aria-labelledby="occurrences-title">
          <h2 id="occurrences-title">Reports</h2>
          <p className="subtle">The representative report supplies the text used as this group’s title.</p>
          {clusters.map((copies) => {
            const key = sameText(copies[0]);
            const first = copies.find((ev) => ev.id === group.representative.event_id) ?? copies[0];
            const rest = copies.filter((ev) => ev !== first);
            const selectedInCluster = selectedEvents.filter((id) => copies.some((ev) => ev.id === id)).length;
            const open = shownCopies[key] ?? rest.some((ev) => ev.id === highlight);
            const latest = copies.reduce((last, ev) => (ev.system.received_at > last ? ev.system.received_at : last), "");
            return (
              <React.Fragment key={first.id}>
                {occurrence(first, rest.length > 0 && (
                  <p className="identical-reports">
                    {rest.length} more loaded {rest.length === 1 ? "report" : "reports"} with identical text
                    {latest && <>, last <time dateTime={latest} title={exactDate(latest)}>{relativeDate(latest)}</time></>}
                    {selectedInCluster > 0 && <span>{selectedInCluster} selected for split</span>}
                    <button type="button" className="text-button" aria-describedby={copies.length >= group.occurrence_count ? `select-all-hint-${first.id}` : "split-hint"} disabled={copies.length >= group.occurrence_count} onClick={() => { setMoreActions(true); setSelectedEvents(current => [...new Set([...current, ...copies.map(ev => ev.id)])]); }}>Select all {copies.length} for split</button>
                    {copies.length >= group.occurrence_count && <span className="subtle" id={`select-all-hint-${first.id}`}>Keep at least one report in this group.</span>}
                    <button type="button" className="text-button" aria-expanded={open} onClick={() => setShownCopies((current) => ({ ...current, [key]: !open }))}>
                      {open ? "Hide identical reports" : `Show all ${copies.length} loaded`}
                    </button>
                    {more && <span>More reports may follow.</span>}
                  </p>
                ))}
                {open && rest.map((ev) => occurrence(ev))}
              </React.Fragment>
            );
          })}
          {!events.length && <p>No reports found.</p>}
          {/* Directly under the list, so it stays next to the reports on narrow screens too. */}
          {more && <button className="quiet-button load-more-occurrences" onClick={async () => {
            try {
              const page = await apiRequest<{ items: Event[]; next_cursor: string | null }>(`admin/groups/${groupId}/events?cursor=${encodeURIComponent(more)}`);
              setEvents(current => [...current, ...page.items]);
              setMore(page.next_cursor);
            } catch (e) { setError(e instanceof Error ? e.message : "Could not load reports."); }
          }}>Load more reports</button>}
        </section>
        </div><div className="group-detail-curation"><div className="panel">
          <section aria-labelledby="admin-notes-title">
          <h3 id="admin-notes-title">Administrator notes</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void mutate(`admin/groups/${groupId}/notes`, "POST", {
                body: note,
              }).then(saved => { if (saved) setNote(""); });
            }}
          >
            <label htmlFor="group-note">Administrator note</label>
            <textarea
              id="group-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={4000}
            />
            <p className="inline-note" id="note-visibility">Visible to administrators only.{!note.trim() && " Type a note first to enable Add note."}</p>
            <button className="primary-button" disabled={!note.trim()} aria-disabled={!note.trim()} aria-describedby="note-visibility">Add note</button>
          </form>
          <ul>
            {group.notes.map((n) => (
              <li key={n.id}>
                {safe(n.body)}
                {deleteNoteId === n.id ? <span className="inline-confirm"><span>Delete this note?</span><button className="danger-button" onClick={() => { setDeleteNoteId(null); void mutate(`admin/groups/${groupId}/notes/${n.id}`, "DELETE", {}); }}>Delete</button><button className="quiet-button" onClick={() => setDeleteNoteId(null)}>Keep</button></span> : <button
                  className="danger-button"
                  onClick={() => setDeleteNoteId(n.id)}
                >
                  Delete note
                </button>}
              </li>
            ))}
          </ul>
          </section>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void mutate(`admin/groups/${groupId}/tags`, "PATCH", {
                add: [tag],
              }).then(saved => { if (saved) setTag(""); });
            }}
          >
            <label htmlFor="group-tag">Add tag</label>
            <input
              id="group-tag"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
            />
            <button className="primary-button" disabled={!tag.trim()} aria-disabled={!tag.trim()} aria-describedby="tag-hint">Add tag</button>
          </form>
          <p className="inline-note" id="tag-hint">
            Tag edits do not re-route existing feedback.{!tag.trim() && " Enter a tag first to enable Add tag."}
          </p>
          <div>
            {group.tags.map((t) => (
              <span className="scope-chip" key={t.slug}>
                {t.name}{" "}
                <button
                  className="text-button tag-remove"
                  aria-label={`Remove tag ${t.name}`}
                  onClick={() =>
                    void mutate(`admin/groups/${groupId}/tags`, "PATCH", {
                      remove: [t.slug],
                    })
                  }
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <details className="triage-more" open={moreActions} onToggle={e => setMoreActions(e.currentTarget.open)}>
            <summary>More actions</summary>
            <div className="action-row">
              <button className="quiet-button" onClick={e => openDialog("merge", e.currentTarget)}>Merge groups</button>
              <button className="quiet-button" disabled={!selectedEvents.length || selectedEvents.length >= group.occurrence_count} aria-describedby="split-hint" onClick={e => { setSplitRepresentative(""); openDialog("split", e.currentTarget); }}>Split selected reports ({selectedEvents.length})</button>
            </div>
            <p className="inline-note" id="split-hint">{!selectedEvents.length ? "Select a report to enable splitting." : selectedEvents.length >= group.occurrence_count ? "Keep at least one report in this group." : "Selected reports will move to a new group."}</p>
            <section aria-labelledby="similar-title"><h3 id="similar-title">Similar groups</h3><button className="quiet-button" onClick={async () => { try { const r = await apiRequest<{items:{group_id:string;question_excerpt:string;score:number}[]}>(`admin/groups/${groupId}/similar`); setSimilar(r.items); } catch(err) { setError(err instanceof Error ? err.message : 'Could not load similar groups.'); } }}>Find similar groups</button>{similar && (similar.length ? <ul>{similar.map(item => <li key={item.group_id}>{item.question_excerpt} <button className="text-button" onClick={e => openDialog('merge', e.currentTarget, undefined, [item.group_id])}>Merge this group</button></li>)}</ul> : <p className="subtle">No similar groups found.</p>)}</section>
          </details>
        </div>
        </div></div>
        <section>
          <h2>Group history</h2>
          {historyRuns.map((run, index) => run.length > 1 ? (
            <p key={run[0].id}>
              {/* Only the newest page is loaded, so the oldest run can be longer than what we see. */}
              {run.length}{olderHistory && index === historyRuns.length - 1 ? " or more" : ""} reports were added, from {new Date(run[run.length - 1].created_at).toLocaleString()} to {new Date(run[0].created_at).toLocaleString()}.
            </p>
          ) : run.map((h) => (
            <p key={h.id}>
              {historyActionSentence(h)} <time dateTime={h.created_at}>{new Date(h.created_at).toLocaleString()}</time>.
            </p>
          )))}
        </section>
        <section>
          <h2>Delivery history</h2>
          {!deliveries.length && <div className="empty-card"><p>No deliveries for this group yet. Deliveries appear when a routing rule matches.</p><button className="text-button" onClick={() => navigate(`/?project=${encodeURIComponent(group.project.id)}#routing`)}>Open routing</button></div>}
          {deliveries.map((d) => (
            <article className="panel" key={d.id}>
              <p>
                {d.status} · {d.attempt_count} attempts · report {d.event_id}
              </p>
              <button
                className="quiet-button"
                onClick={async () => {
                  try {
                    setAttempts(await apiRequest(`deliveries/${d.id}`));
                  } catch (e) {
                    setError(
                      e instanceof Error
                        ? e.message
                        : "Could not load attempts.",
                    );
                  }
                }}
              >
                View attempts
              </button>
              {d.status === "failed" && <p><strong>Failure reason:</strong> {d.last_error_message || "No failure reason recorded."}</p>}
              {d.status === "failed" && (
                <button
                  onClick={() =>
                    void mutate(`deliveries/${d.id}/retry`, "POST", {})
                  }
                >
                  Retry
                </button>
              )}
            </article>
          ))}
          {deliveryCursor && <button className="quiet-button" disabled={deliveryLoading} onClick={async () => {
            setDeliveryLoading(true);
            try {
              const page = await apiRequest<DeliveryPage>(`deliveries?group_id=${groupId}&limit=50&cursor=${encodeURIComponent(deliveryCursor)}`);
              setDeliveries(current => { const ids = new Set(current.map(item => item.id)); return [...current, ...page.items.filter(item => !ids.has(item.id))]; });
              setDeliveryCursor(page.next_cursor);
            } catch (e) { setError(e instanceof Error ? e.message : "Could not load deliveries."); }
            finally { setDeliveryLoading(false); }
          }}>{deliveryLoading ? "Loading…" : "Load more deliveries"}</button>}
        </section>
        {attempts && (
          <div
            className="dialog-backdrop"
            role="presentation"
            onClick={() => setAttempts(null)}
          >
            <section
              className="confirm-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="attempt-title"
              onClick={(e) => e.stopPropagation()}
            >
              <h2 id="attempt-title">Delivery attempts</h2>
              {safe(attempts)}
              <button onClick={() => setAttempts(null)}>Close</button>
            </section>
          </div>
        )}
        {dialog && (
          <div className="dialog-backdrop" role="presentation" onMouseDown={e => { if (e.target === e.currentTarget) closeDialog(); }}>
            <section className="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="action-dialog-title" tabIndex={-1} ref={dialogRef} onKeyDown={e => {
              if (e.key === "Escape" && !saving) { e.stopPropagation(); closeDialog(); }
              if (e.key === "Tab") {
                const focusable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex="0"]'));
                const first = focusable[0], last = focusable[focusable.length - 1];
                if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
                else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
              }
            }}>
              {dialog === "merge" ? <>
                <h2 id="action-dialog-title">Merge groups into this group</h2>
                <label htmlFor="merge-search">Search compatible groups</label>
                <input id="merge-search" type="search" value={mergeQuery} onChange={e => setMergeQuery(e.target.value)} />
                {mergeLoading ? <p role="status">Loading compatible groups…</p> : listedSources.length ? <fieldset><legend>Select source groups</legend>{listedSources.map(source => <label key={source.id}><input type="checkbox" checked={sourceIds.includes(source.id)} onChange={e => { const checked = e.target.checked; if (checked) setPinned(rows => rows.some(row => row.id === source.id) ? rows : [...rows, source]); setSourceIds(ids => checked ? [...ids, source.id] : ids.filter(id => id !== source.id)); }} />{source.representative.question_excerpt ?? source.representative.question ?? source.id} ({source.occurrence_count} {source.occurrence_count === 1 ? "report" : "reports"})</label>)}</fieldset> : <p>No compatible groups found.</p>}
                {group.status === "resolved" || group.status === "dismissed" ? <p className="inline-note">This target is {group.status}; it will keep that status after the merge.</p> : null}
                <p>Selected groups and their reports, notes and history will be moved into this group.</p>
              </> : dialog === "split" ? <>
                <h2 id="action-dialog-title">Split selected reports</h2>
                <p>Selected reports move into a new open group. At least one report must remain here.</p>
                {selectedEvents.length >= group.occurrence_count && <p role="alert">Select fewer than all reports to split.</p>}
                <label htmlFor="split-representative">Representative for the new group (optional)</label>
                <select id="split-representative" value={splitRepresentative} onChange={e => setSplitRepresentative(e.target.value)}><option value="">First selected report</option>{events.filter(ev => selectedEvents.includes(ev.id)).map(ev => <option key={ev.id} value={ev.id}>{ev.id}</option>)}</select>
              </> : <>
                <h2 id="action-dialog-title">Delete this report?</h2>
                <p>Its delivery records will be removed. Copies already sent to destinations cannot be recalled.</p>
                {group.occurrence_count === 1 && <p role="alert">This is the last report. The group and its notes will also be deleted, and you will return to the inbox.</p>}
              </>}
              {error && <p role="alert" className="error-message">{error}</p>}
              <div className="action-row"><button className="quiet-button" onClick={closeDialog} disabled={saving}>Cancel</button><button className={dialog === "delete" ? "danger-button" : ""} onClick={() => void confirmAction()} disabled={saving || (dialog === "merge" && chosen.length === 0) || (dialog === "split" && (!selectedEvents.length || selectedEvents.length >= group.occurrence_count))}>{saving ? "Working…" : dialog === "merge" ? "Confirm merge" : dialog === "split" ? "Confirm split" : "Delete report"}</button></div>
            </section>
          </div>
        )}
      </section>
    </main>
  );
}
