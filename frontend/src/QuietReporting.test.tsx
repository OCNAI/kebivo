import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DashboardSummary } from './DashboardSummary';
import { GroupDetail } from './GroupDetail';
import { FollowUp, relativeDate } from './Inbox';
import { App } from './main';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const DAY = 86400000;
const daysFromNow = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const json = (value: unknown) => new Response(JSON.stringify(value));

describe('telling a fix that held from reporting that broke', () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); history.replaceState({}, '', '/'); vi.restoreAllMocks(); });
  const resolved = { status: 'resolved', resolved_at: daysFromNow(-3), project: { id: 'p1' } };

  it('does not describe a future timestamp as upcoming', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-10T12:00:00Z');
    vi.setSystemTime(now);
    expect(relativeDate(new Date(now.getTime() + 3000).toISOString())).not.toContain('in');
    vi.useRealTimers();
  });

  it('says when the project has sent nothing since the resolve', () => {
    act(() => root.render(<FollowUp group={{ ...resolved, reports_since_resolved: 0 }} />));
    expect(container.textContent).toContain('no new reports since');
    expect(container.textContent).toContain('No reports at all from this project since. Check the integration.');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/?project=p1');
    expect(container.querySelector('a')?.className).toBe('app-link');
  });

  it('keeps quiet about project traffic for the first 24 hours after a resolve', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-10T12:00:00Z');
    vi.setSystemTime(now);
    const recent = { status: 'resolved', resolved_at: new Date(now.getTime() - 23 * 60 * 60 * 1000).toISOString(), project: { id: 'p1' } };
    act(() => root.render(<FollowUp group={{ ...recent, reports_since_resolved: 0 }} />));
    expect(container.textContent).toContain('Resolved 23 hours ago, no new reports since');
    expect(container.querySelector('.follow-up-traffic')).toBeNull();
    const old = { ...recent, resolved_at: new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString() };
    act(() => root.render(<FollowUp group={{ ...old, reports_since_resolved: 0 }} />));
    expect(container.textContent).toContain('No reports at all from this project since.');
    vi.useRealTimers();
  });

  it('treats a resolve stamped slightly ahead of the browser clock as just resolved', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-10T12:00:00Z');
    vi.setSystemTime(now);
    const ahead = { status: 'resolved', resolved_at: new Date(now.getTime() + 1000).toISOString(), project: { id: 'p1' } };
    act(() => root.render(<FollowUp group={{ ...ahead, reports_since_resolved: 0 }} />));
    expect(container.textContent).toContain('no new reports since');
    expect(container.textContent).not.toContain('in 1 second');
    expect(container.querySelector('.follow-up-traffic')).toBeNull();
    vi.useRealTimers();
  });

  it('does not show a future relative time for the report that reopened a group', () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-10T12:00:00Z');
    vi.setSystemTime(now);
    const receivedAt = new Date(now.getTime() + 3000).toISOString();
    act(() => root.render(<FollowUp group={{
      status: 'open',
      reopened: {
        reopened_at: receivedAt,
        resolved_at: new Date(now.getTime() - DAY).toISOString(),
        new_occurrences: 1,
        report: { event_id: 'e1', question_excerpt: 'Where is my order?', received_at: receivedAt },
      },
    }} />));
    const reportLine = container.querySelector('.follow-up-report')!;
    expect(reportLine.textContent).toContain('Report that reopened it,');
    expect(reportLine.textContent).not.toContain('in ');
    vi.useRealTimers();
  });

  it('counts the project traffic when the fix held', () => {
    act(() => root.render(<FollowUp group={{ ...resolved, reports_since_resolved: 14 }} />));
    expect(container.textContent).toContain('This project sent 14 other reports in that time.');
    act(() => root.render(<FollowUp group={{ ...resolved, reports_since_resolved: 1 }} />));
    expect(container.textContent).toContain('This project sent 1 other report in that time.');
    act(() => root.render(<FollowUp group={resolved} />));
    expect(container.textContent).not.toContain('This project');
  });

  it('shows the reopening report under the change on first load, with Load more under the list', async () => {
    const report = { event_id: 'e27', question_excerpt: 'Do you ship to Canada now?', previous_answer_excerpt: 'We only ship within the United States.', received_at: daysFromNow(-0.1) };
    globalThis.fetch = vi.fn(async input => {
      const url = String(input);
      if (url.includes('/admin/groups/g1/events')) return json({ items: [{ id: 'e1', event_type: 'knowledge_gap', match: { method: 'initial', triggered_reopen: false }, agent_reported: { question: 'Do you ship to Canada?' }, system: { submitted_via: 'rest', received_at: daysFromNow(-9) }, tags: [] }], next_cursor: 'page-2' });
      if (url.includes('/admin/groups/g1/history') || url.includes('/deliveries?')) return json({ items: [], next_cursor: null });
      return json({ id: 'g1', status: 'open', occurrence_count: 27, representative: { event_id: 'e1', question: 'Do you ship to Canada?' }, project: { id: 'p1', name: 'Shop' }, event_type: 'knowledge_gap', notes: [], tags: [], resolved_at: null, resolution_note: { id: 'n1', body: 'Added Canada to the FAQ' }, reopened: { reopened_at: report.received_at, resolved_at: daysFromNow(-2), new_occurrences: 1, report } });
    }) as typeof fetch;
    await act(async () => { root.render(<GroupDetail groupId="g1" navigate={() => {}} />); await tick(); await tick(); });
    const followUp = container.querySelector('.group-chips + .follow-up')!;
    expect(followUp.textContent).toContain('You changed: Added Canada to the FAQReport that reopened it, ');
    expect(followUp.textContent).toContain('Do you ship to Canada now? Your bot answered: We only ship within the United States.');
    expect(followUp.querySelectorAll('q.safe-text[dir="auto"]')).toHaveLength(2);
    const occurrences = container.querySelector('section[aria-labelledby="occurrences-title"]')!;
    const loadMore = [...occurrences.querySelectorAll('button')].find(button => button.textContent === 'Load more reports');
    expect(loadMore).toBeTruthy();
    expect(occurrences.lastElementChild).toBe(loadMore);
  });

  it('labels the summary when sample data is left out', async () => {
    globalThis.fetch = vi.fn(async () => json({ total_groups: 1, total_events: 1, groups_by_status: { open: 1 }, failed_deliveries_last_24h: 0, sample_excluded: true, top_open_gaps: [] })) as typeof fetch;
    await act(async () => { root.render(<DashboardSummary navigate={() => {}} />); await tick(); });
    expect(container.textContent).toContain('Across your projects. Sample data is left out.');
  });

  it('shows the last real report per project and warns about tokens expiring within a week', async () => {
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null, settings: {}, tags: [], created_at: '', updated_at: '', last_real_report_at: daysFromNow(-9) };
    const sample = { ...project, id: 's1', name: 'Sample shop', slug: 'sample-shop', is_sample: true, last_real_report_at: null };
    const quiet = { ...project, id: 'p2', name: 'New bot', slug: 'new-bot', last_real_report_at: null };
    const token = (id: string, expires_at: string | null, revoked_at: string | null = null) => ({ id, name: id, prefix: 'kebivo_pt_ab', scopes: ['gaps:write'], created_at: daysFromNow(-30), expires_at, last_used_at: null, revoked_at });
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return json({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' });
      if (path.endsWith('/projects?limit=100')) return json({ items: [project, quiet, sample] });
      if (path.endsWith('/projects/p1')) return json(project);
      if (path.endsWith('/projects/p1/tokens')) return json({ items: [token('soon', daysFromNow(5)), token('later', daysFromNow(60)), token('never', null), token('gone', daysFromNow(-1)), token('revoked', daysFromNow(2), daysFromNow(-1))] });
      return json({});
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await tick(); });
    const choices = [...container.querySelectorAll('.project-choice')].map(choice => choice.textContent ?? '');
    expect(choices[0]).toContain('Last real report 9 days ago');
    expect(choices[1]).toContain('No real reports yet');
    expect(choices[2]).not.toMatch(/real report/i);
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')!.click(); await tick(); await tick(); });
    const headers = [...container.querySelectorAll('thead th')].map(th => th.textContent);
    expect(headers).toContain('Expires');
    const rows = Object.fromEntries([...container.querySelectorAll('tbody tr')].map(row => [row.querySelector('th')!.firstChild!.textContent, row.textContent ?? '']));
    expect(rows.soon).toContain('Expires in 5 days');
    expect(rows.later).not.toContain('Expires in');
    expect(rows.never).toContain('Never');
    expect(rows.gone).toContain('Expired');
    expect(rows.revoked).not.toMatch(/Expire/);
  });
});
