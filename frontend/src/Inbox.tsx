import React from 'react';
import { apiRequest } from './api';
import { FirstRunEmpty, SampleBadge } from './FirstRun';

type FollowUpInfo = { status: string; project?: { id: string }; representative?: { question_excerpt?: string; question?: string }; resolved_at?: string | null; last_seen_at?: string | null; reopened?: { reopened_at: string; resolved_at: string | null; new_occurrences: number; answer_changed?: boolean | null; report?: { event_id: string; question_excerpt: string; previous_answer_excerpt?: string | null; received_at: string } | null } | null; resolution_note?: { id: string; body: string } | null; reports_since_resolved?: number | null; merged_since_resolved?: number; similar_since_resolved?: number };
type Group = FollowUpInfo & { id: string; project: { id: string; name: string; slug: string; is_sample?: boolean }; event_type: string; representative: { event_id: string; question_excerpt: string }; latest_answer_excerpt?: string | null; tags: { slug: string; name: string }[]; status: string; occurrence_count: number; first_seen_at: string; last_seen_at: string; delivery_summary: { delivered: number; in_progress: number; failed: number } };
type Page = { items: Group[]; next_cursor: string | null };
type GroupSummary = { total_groups: number; groups_by_status: Record<string, number>; reopened?: number };
const statuses = ['open', 'in_progress', 'resolved', 'dismissed'];
const sorts = [['last_activity_desc', 'Last seen (newest)'], ['last_activity_asc', 'Last seen (oldest)'], ['occurrences_desc', 'Most reports'], ['occurrences_asc', 'Fewest reports'], ['status', 'Status'], ['first_reported_desc', 'First seen (newest)']] as const;
const statusLabels: Record<string, string> = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', dismissed: 'Dismissed' };
export const exactDate = (value: string) => new Date(value).toLocaleString();
export function relativeDate(value: string) {
  const seconds = Math.min(0, Math.round((new Date(value).getTime() - Date.now()) / 1000));
  const units: [number, Intl.RelativeTimeFormatUnit][] = [[31536000, 'year'], [2592000, 'month'], [86400, 'day'], [3600, 'hour'], [60, 'minute']];
  const unit = units.find(([size]) => Math.abs(seconds) >= size);
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(unit ? Math.round(seconds / unit[0]) : seconds, unit?.[1] ?? 'second');
}
// A resolved_at slightly ahead of the browser clock still counts as just resolved.
const resolvedWithinQuietGrace = (resolvedAt: number) => Date.now() - resolvedAt < 24 * 60 * 60 * 1000;
// The reopened line uses the row's relative form, until a date reads better than "3 weeks ago".
const resolvedThisWeek = (resolvedAt: string) => Date.now() - Date.parse(resolvedAt) < 7 * 24 * 60 * 60 * 1000;
// One line under the title, so a wrong answer doesn't read like an unanswered question.
function BotAnswer({ group }: { group: Group }) {
  const answer = group.latest_answer_excerpt;
  return answer ? <span className="bot-answer" dir="auto" title={answer}>Bot said: <q dir="auto">{answer}</q></span> : null;
}

export function FollowUp({ group }: { group: FollowUpInfo }) {
  const note = group.resolution_note && <span className="follow-up-note safe-text" dir="auto" title={group.resolution_note.body}>You changed: {group.resolution_note.body}</span>;
  if (group.reopened) {
    const { resolved_at: resolvedAt, new_occurrences: count, answer_changed: changed, report } = group.reopened;
    const recent = resolvedAt && resolvedThisWeek(resolvedAt);
    const answer = changed === true ? ' Answer changed since you resolved it.' : changed === false ? ' Same answer as before you resolved it.' : '';
    const title = group.representative?.question_excerpt ?? group.representative?.question;
    const questionDiffers = title?.trim().toLocaleLowerCase() !== report?.question_excerpt.trim().toLocaleLowerCase();
    return <span className="follow-up"><span className="status status-reopened">Reopened</span> <span>{count} new {count === 1 ? 'report' : 'reports'} since you resolved it{resolvedAt && <> {recent ? '' : 'on '}<time dateTime={resolvedAt} title={exactDate(resolvedAt)}>{recent ? relativeDate(resolvedAt) : new Date(resolvedAt).toLocaleDateString()}</time></>}.{answer}</span>{note}{report && <span className="follow-up-report">Report that reopened it, <time dateTime={report.received_at} title={exactDate(report.received_at)}>{relativeDate(report.received_at)}</time>.{questionDiffers && <> <q className="safe-text" dir="auto">{report.question_excerpt}</q></>}{report.previous_answer_excerpt && <> Your bot answered: <q className="safe-text" dir="auto">{report.previous_answer_excerpt}</q></>}</span>}</span>;
  }
  if (group.status !== 'resolved' || !group.resolved_at) return null;
  const resolvedAt = Date.parse(group.resolved_at);
  // Only an administrator merge adds a later report without reopening the group.
  const merged = group.merged_since_resolved ?? 0;
  if (merged > 0) {
    return <span className="follow-up"><span>{merged} {merged === 1 ? 'report' : 'reports'} since you resolved it (merged in). Review them, and reopen the group if the fix did not hold.</span>{note}</span>;
  }
  // "No new reports" only means something if the project is still reporting at all.
  const others = group.reports_since_resolved;
  // Open questions since the resolve that may be this one reworded, as listed on the group page.
  const similar = group.similar_since_resolved ?? 0;
  if (others === 0 && similar === 0 && resolvedWithinQuietGrace(resolvedAt)) {
    return <span className="follow-up"><span>Resolved <time dateTime={group.resolved_at} title={exactDate(group.resolved_at)}>{relativeDate(group.resolved_at)}</time>, no new reports since</span>{note}</span>;
  }
  const traffic = others == null || (others === 0 && similar > 0) ? null : others > 0
    ? <span className="follow-up-traffic">{others} {others === 1 ? 'report on another question' : 'reports on other questions'} since.</span>
    : <span className="follow-up-traffic follow-up-warning">No reports at all from this project since. {group.project ? <a className="app-link" href={`/?project=${encodeURIComponent(group.project.id)}`}>Check the integration.</a> : 'Check the integration.'}</span>;
  // An exact repeat reopens the group, but a reworded one opens a new group: with other traffic,
  // "no new reports" could be false. The list searches only its first rows and leaves the count
  // out on the rest; those can't say "no exact repeats" either.
  const unsearched = group.similar_since_resolved === undefined && others !== 0;
  const since = similar > 0 ? <> · {similar} similar {similar === 1 ? 'question' : 'questions'} since</> : unsearched ? null : <>, {others === 0 ? 'no new reports since' : 'no exact repeats since'}</>;
  return <span className="follow-up"><span>Resolved <time dateTime={group.resolved_at} title={exactDate(group.resolved_at)}>{relativeDate(group.resolved_at)}</time>{since}</span>{traffic}{note}</span>;
}

export function Inbox({ navigate }: { path?: string; navigate: (url: string) => void }) {
  const params = new URLSearchParams(window.location.search);
  const projectId = params.get('project_id') ?? '';
  const eventType = params.get('event_type') ?? '';
  const status = params.getAll('status');
  const tags = params.getAll('tag');
  const q = params.get('q') ?? '';
  const firstFrom = (params.get('first_seen_from') ?? '').slice(0, 10);
  const firstTo = (params.get('first_seen_to') ?? '').slice(0, 10);
  const lastFrom = (params.get('last_seen_from') ?? '').slice(0, 10);
  const lastTo = (params.get('last_seen_to') ?? '').slice(0, 10);
  const minOccurrences = params.get('min_occurrences') ?? '';
  const reopened = params.get('reopened') === 'true';
  const changedFrom = params.get('status_changed_from') ?? '';
  const sort = params.get('sort') ?? 'last_activity_desc';
  const [projects, setProjects] = React.useState<{ id: string; name: string; is_sample?: boolean }[]>([]);
  const [items, setItems] = React.useState<Group[]>([]);
  const [summary, setSummary] = React.useState<GroupSummary | null>(null);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [moreLoading, setMoreLoading] = React.useState(false);
  const [error, setError] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = React.useState(false);
  const [searchState, setSearchState] = React.useState({ source: q, value: q });
  const searchDraft = searchState.source === q ? searchState.value : q;
  React.useEffect(() => {
    if (searchDraft === q) return;
    const timer = window.setTimeout(() => {
      const next = new URLSearchParams(window.location.search);
      if (searchDraft) next.set('q', searchDraft); else next.delete('q');
      history.replaceState({}, '', `/inbox${next.size ? `?${next}` : ''}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchDraft, q]);

  React.useEffect(() => { let active = true; apiRequest<{ items: { id: string; name: string; is_sample?: boolean }[] }>('projects?limit=100').then(r => { if (active) setProjects(r.items); }).catch(() => {}); return () => { active = false; }; }, []);
  React.useEffect(() => { const refresh = () => { setLoading(true); setRetry(value => value + 1); void apiRequest<{ items: { id: string; name: string; is_sample?: boolean }[] }>('projects?limit=100').then(r => setProjects(r.items)).catch(() => {}); }; addEventListener('sample-data-refresh', refresh); return () => removeEventListener('sample-data-refresh', refresh); }, []);
  React.useEffect(() => { let active = true; const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''; apiRequest<GroupSummary>(`admin/groups/summary${query}`).then(result => { if (active) setSummary(result); }).catch(() => {}); return () => { active = false; }; }, [projectId]);
  const filterKey = [projectId, eventType, status.join(','), tags.join(','), q, firstFrom, firstTo, lastFrom, lastTo, minOccurrences, reopened, changedFrom, sort].join('|');
  const filterKeyRef = React.useRef(filterKey);
  React.useLayoutEffect(() => { filterKeyRef.current = filterKey; }, [filterKey]);
  React.useEffect(() => {
    let active = true;
    const query = new URLSearchParams(window.location.search);
    query.set('limit', '50'); query.delete('cursor');
    apiRequest<Page>(`admin/groups?${query}`).then(result => { if (active) { setItems(result.items ?? []); setCursor(result.next_cursor ?? null); setError(''); } }).catch(e => { if (active) setError(e instanceof Error ? e.message : 'Could not load groups.'); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [filterKey, retry]);

  function update(key: string, value: string, replace = false) {
    setError(''); setLoading(true);
    const next = new URLSearchParams(window.location.search);
    if (replace) next.delete(key);
    if (value) { if (key === 'tag') next.append(key, value); else next.set(key, value); } else if (!replace) next.delete(key);
    navigate(`/inbox${next.size ? `?${next}` : ''}`);
  }
  function setStatuses(next: string[]) {
    setError(''); setLoading(true);
    const params = new URLSearchParams(window.location.search); params.delete('status'); next.forEach(value => params.append('status', value));
    navigate(`/inbox${params.size ? `?${params}` : ''}`);
  }
  const availableTags = Array.from(new Map(items.flatMap(item => item.tags).map(tag => [tag.slug, tag])).values());
  function clearFilters() { setMoreOpen(false); navigate('/inbox'); setLoading(true); setError(''); }
  function removeTag(tag: string) { setLoading(true); setError(''); const params = new URLSearchParams(window.location.search); params.delete('tag'); tags.filter(item => item !== tag).forEach(item => params.append('tag', item)); navigate(`/inbox${params.size ? `?${params}` : ''}`); }
  async function loadMore() {
    if (!cursor) return; const requestedFilterKey = filterKey; setMoreLoading(true); setError('');
    const query = new URLSearchParams(window.location.search); query.set('limit', '50'); query.set('cursor', cursor);
    try { const result = await apiRequest<Page>(`admin/groups?${query}`); if (filterKeyRef.current !== requestedFilterKey) return; setItems(current => { const ids = new Set(current.map(item => item.id)); const appended = result.items.filter(item => { if (ids.has(item.id)) return false; ids.add(item.id); return true; }); return [...current, ...appended]; }); setCursor(result.next_cursor); }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not load more groups.'); } finally { setMoreLoading(false); }
  }
  const filtered = Boolean(projectId || eventType || status.length || tags.length || q || firstFrom || firstTo || lastFrom || lastTo || minOccurrences || reopened || changedFrom);
  const moreFilterCount = Number(Boolean(projectId)) + Number(Boolean(eventType)) + Number(Boolean(firstFrom || firstTo)) + Number(Boolean(lastFrom || lastTo)) + Number(Boolean(minOccurrences)) + tags.length;
  const statusCounts = summary?.groups_by_status ?? {};
  const statusCountLabel = statuses.map(value => `${statusLabels[value]} ${statusCounts[value] ?? 0}`).join(', ');
  return <main className="dashboard-main inbox-page"><section className="dashboard" aria-labelledby="inbox-title">
    <div className="dashboard-heading"><div><div className="eyebrow">FEEDBACK</div><h1 id="inbox-title" tabIndex={-1}>Group inbox</h1><p className="subtle">Recurring questions, grouped by project and type.</p></div></div>
    <StarPrompt />
    {error && <div role="alert" className="error-message"><span>{error}</span> <button className="quiet-button" onClick={() => { setLoading(true); setRetry(v => v + 1); }}>Retry</button></div>}
    <section className="panel inbox-filter-panel" aria-label="Group inbox filters">
      <button type="button" className="quiet-button mobile-filter-toggle" aria-expanded={mobileFiltersOpen} onClick={() => setMobileFiltersOpen(value => !value)}>Filters{filtered ? ` (${Number(Boolean(projectId))+Number(Boolean(eventType))+status.length+tags.length+Number(Boolean(q))+Number(Boolean(firstFrom||firstTo))+Number(Boolean(lastFrom||lastTo))+Number(Boolean(minOccurrences))+Number(reopened)+Number(Boolean(changedFrom))})` : ''}</button>
      <div className={`inbox-filter-content${mobileFiltersOpen ? ' is-open' : ''}`}>
      <div className="group-filters">
        <label className="wide-filter">Search<input aria-label="Search groups" type="search" value={searchDraft} onChange={e => setSearchState({ source: q, value: e.target.value })} placeholder="Search questions" /></label>
        <fieldset className="status-filter"><legend>Status</legend><div className="status-filter-row"><div role="group" aria-label={`Filter by status. Total groups by status: ${statusCountLabel}`} className="status-toggles">{statuses.map(value => <button type="button" key={value} aria-pressed={status.includes(value)} className={`status-toggle${status.includes(value) ? ' is-selected' : ''}`} onClick={() => setStatuses(status.includes(value) ? status.filter(item => item !== value) : [...status, value])}>{statusLabels[value]} <span>{statusCounts[value] ?? 0}</span></button>)}</div><button type="button" aria-pressed={reopened} className={`status-toggle reopened-toggle${reopened ? ' is-selected' : ''}`} onClick={() => update('reopened', reopened ? '' : 'true')} title="Resolved groups that came back with new reports">Reopened <span>{summary?.reopened ?? 0}</span></button></div></fieldset>
        <label>Sort<select aria-label="Sort groups" value={sort} onChange={e => update('sort', e.target.value)}>{sorts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      <details className="more-filters" open={moreFilterCount > 0 || moreOpen} onToggle={e => setMoreOpen(e.currentTarget.open)}><summary>More filters{moreFilterCount ? <span className="filter-count">{moreFilterCount}</span> : null}</summary>
        <div className="more-filter-grid"><label>Project<select aria-label="Filter by project" value={projectId} onChange={e => update('project_id', e.target.value)}><option value="">All projects</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.is_sample ? ' · Sample' : ''}</option>)}</select></label>
        <label>Type<select aria-label="Filter by type" value={eventType} onChange={e => update('event_type', e.target.value)}><option value="">All types</option><option value="knowledge_gap">Knowledge gap</option><option value="knowledge_correction">Knowledge correction</option></select></label>
        <label>Minimum reports<input aria-label="Minimum reports" type="number" min="1" value={minOccurrences} onChange={e => update('min_occurrences', e.target.value)} /></label>
        {([['first_seen_from','First seen from (UTC day)',firstFrom],['first_seen_to','First seen to (UTC day)',firstTo],['last_seen_from','Last seen from (UTC day)',lastFrom],['last_seen_to','Last seen to (UTC day)',lastTo]] as const).map(([key,label,value]) => <label key={key}>{label}<input aria-label={label} type="date" value={value} onChange={e => update(key, e.target.value ? `${e.target.value}T${key.endsWith('_to') ? '23:59:59' : '00:00:00'}Z` : '')} /></label>)}
        <label>Tag<select aria-label="Filter by existing tag" value="" onChange={e => e.target.value && update('tag', e.target.value)}><option value="">Choose a tag…</option>{availableTags.filter(tag => !tags.includes(tag.slug)).map(tag => <option key={tag.slug} value={tag.slug}>{tag.name}</option>)}</select></label></div>
      </details>
      <div className="filter-chips" role="group" aria-label="Active filters">{status.map(s => <button key={s} type="button" className="scope-chip" onClick={() => setStatuses(status.filter(value => value !== s))} aria-label={`Remove status ${statusLabels[s]}`}>Status: {statusLabels[s]} ×</button>)}{tags.map(tag => <button key={tag} type="button" className="scope-chip" onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`}>Tag: {availableTags.find(item => item.slug === tag)?.name ?? tag} ×</button>)}{reopened && <button type="button" className="scope-chip" onClick={() => update('reopened', '')} aria-label="Remove reopened filter">Reopened ×</button>}{changedFrom && <button type="button" className="scope-chip" onClick={() => update('status_changed_from', '')} aria-label="Remove status changed filter">Status changed since {new Date(changedFrom).toLocaleDateString()} ×</button>}</div>
      </div>
      <div className="filter-summary"><p aria-live="polite" aria-atomic="true">{loading ? 'Loading groups…' : filtered ? `Showing ${items.length} groups` : `Showing ${items.length} of ${summary?.total_groups ?? items.length} groups`}</p>{filtered && <button type="button" className="text-button" onClick={clearFilters}>Clear filters</button>}</div>
      {loading ? <p role="status">Loading groups…</p> : !error && items.length === 0 ? filtered ? <div className="empty-state"><h2>No matching groups</h2><p>Your filters hide all results. Try changing or clearing them.</p></div> : <FirstRunEmpty navigate={navigate} projectId={projects.find(project => !project.is_sample)?.id} /> : items.length > 0 && <><GroupTable items={items} />{cursor && <button className="quiet-button" onClick={() => void loadMore()} disabled={moreLoading}>{moreLoading ? 'Loading…' : 'Load more'}</button>}</>}
    </section>
  </section></main>;
}

export function StarPrompt() {
  const [visible, setVisible] = React.useState(false);
  React.useEffect(() => {
    let active = true;
    apiRequest<{ show: boolean }>('admin/star-prompt').then(result => {
      if (active) setVisible(result.show);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  function dismiss() {
    setVisible(false);
    void apiRequest('admin/star-prompt/dismiss', { method: 'POST' }).catch(() => {});
  }
  if (!visible) return null;
  return <aside className="star-prompt" aria-label="Support Kebivo">
    <p>Kebivo is free and open source. If it's useful, a GitHub star helps other people find it.</p>
    <a href="https://github.com/OCNAI/kebivo" target="_blank" rel="noopener noreferrer" onClick={dismiss}>Star on GitHub</a>
    <button className="star-prompt-dismiss" type="button" onClick={dismiss}>Dismiss</button>
  </aside>;
}

export function GroupTable({ items }: { items: Group[] }) {
  const normalizeQuestion = (question: string) => question.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Sample groups only pair with sample groups, so real reports never look like duplicates of demo data.
  const duplicateKey = (item: Group) => { const question = normalizeQuestion(item.representative.question_excerpt); return question && `${item.project.is_sample ? 'sample' : 'real'}:${question}`; };
  const counts = new Map<string, number>();
  items.forEach(item => {
    const key = duplicateKey(item);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  const duplicateCount = (item: Group) => counts.get(duplicateKey(item)) ?? 0;
  return <><div className="table-wrap"><table className="inbox-table group-table"><caption className="sr-only">Feedback groups</caption><thead><tr><th>Question</th><th>Project</th><th>Type</th><th>Tags</th><th>Status</th><th>Reports</th><th>First seen</th><th>Last seen</th><th>Delivery</th></tr></thead><tbody>{items.map(item => <tr key={item.id}><td className="question-cell safe-text" dir="auto"><a title={item.representative.question_excerpt} href={`/inbox/groups/${item.id}`}>{item.representative.question_excerpt}</a><BotAnswer group={item} />{duplicateCount(item) > 1 && <span className="possible-duplicates">Possible duplicates ({duplicateCount(item)})</span>}</td><td className="safe-text" dir="auto">{item.project.name} {item.project.is_sample && <SampleBadge />}</td><td>{item.event_type === 'knowledge_gap' ? 'Knowledge gap' : 'Correction'}</td><td>{item.tags.map(tag => <span key={tag.slug} dir="auto" className="scope-chip safe-text">{tag.name}</span>)}</td><td><span className={`status status-${item.status}`}>{statusLabels[item.status] ?? item.status}</span><FollowUp group={item} /></td><td>{item.occurrence_count}</td><td><time dateTime={item.first_seen_at} title={exactDate(item.first_seen_at)}>{relativeDate(item.first_seen_at)}</time></td><td><time dateTime={item.last_seen_at} title={exactDate(item.last_seen_at)}>{relativeDate(item.last_seen_at)}</time></td><td>{item.delivery_summary.failed > 0 ? <span className="delivery-badge delivery-failed">{item.delivery_summary.failed} failed</span> : item.delivery_summary.in_progress > 0 ? <span className="delivery-badge delivery-active">{item.delivery_summary.in_progress} active</span> : <span className="sr-only">No active or failed deliveries</span>}</td></tr>)}</tbody></table></div><div className="group-cards">{items.map(item => <article className="group-card" key={item.id}><a className="group-card-question" href={`/inbox/groups/${item.id}`} title={item.representative.question_excerpt}>{item.representative.question_excerpt}</a><BotAnswer group={item} />{duplicateCount(item) > 1 && <span className="possible-duplicates">Possible duplicates ({duplicateCount(item)})</span>}<div className="group-card-tags">{item.tags.map(tag => <span key={tag.slug} className="scope-chip">{tag.name}</span>)}</div><p>{item.project.name} {item.project.is_sample && <SampleBadge />} · {item.event_type === 'knowledge_gap' ? 'Knowledge gap' : 'Correction'} · <span className={`status status-${item.status}`}>{statusLabels[item.status] ?? item.status}</span> · {item.occurrence_count} {item.occurrence_count === 1 ? 'report' : 'reports'}</p><FollowUp group={item} /><p><time dateTime={item.last_seen_at} title={exactDate(item.last_seen_at)}>{relativeDate(item.last_seen_at)}</time>{item.delivery_summary.failed > 0 ? ` · ${item.delivery_summary.failed} failed` : item.delivery_summary.in_progress > 0 ? ` · ${item.delivery_summary.in_progress} active` : ''}</p></article>)}</div></>;
}
