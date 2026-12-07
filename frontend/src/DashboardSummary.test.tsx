import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DashboardSummary, FirstRunChecklist } from './DashboardSummary';
import { FirstRunEmpty, FirstRunProvider } from './FirstRun';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('Dashboard delivery failure link', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      total_groups: 0,
      total_events: 0,
      groups_by_status: {},
      failed_deliveries_last_24h: 7,
      top_open_gaps: [],
    }))) as typeof fetch;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('links to the failed status filter used by Deliveries', async () => {
    const navigate = vi.fn();
    await act(async () => {
      root.render(<DashboardSummary navigate={navigate} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const failureLink = [...container.querySelectorAll('a')].find((link) =>
      link.textContent?.includes('Delivery failures (24h)'),
    );
    expect(failureLink?.getAttribute('href')).toBe('/deliveries?status=failed');

    await act(async () => failureLink?.click());
    expect(navigate).toHaveBeenCalledWith('/deliveries?status=failed');

    const deliveriesUrl = new URL(failureLink!.href);
    expect(deliveriesUrl.searchParams.get('status')).toBe('failed');
  });

  it('marks delivery failures as needing action and links status tiles to the inbox', async () => {
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const now = container.querySelector('[aria-labelledby="summary-now"]')!;
    expect(now.querySelector('h3')?.textContent).toBe('Now');
    expect([...now.querySelectorAll('.summary-tile')].map(tile => tile.querySelector('span')?.textContent)).toEqual(['Open', 'In progress', 'Delivery failures (24h)']);
    expect(now.querySelector('a[href="/inbox?status=in_progress"]')).not.toBeNull();
    expect(now.querySelector('a[href="/deliveries?status=failed"]')?.classList.contains('danger')).toBe(true);
    expect(now.querySelector('a[href="/deliveries?status=failed"] .summary-alert')?.getAttribute('aria-hidden')).toBe('true');
    expect(now.querySelectorAll('.summary-alert')).toHaveLength(1);
    expect(container.querySelector('[aria-labelledby="summary-total"] a[href="/inbox?status=dismissed"]')).not.toBeNull();
  });

  it('does not link or flag delivery failures when there are none', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ total_groups: 0, total_events: 0, groups_by_status: {}, failed_deliveries_last_24h: 0, top_open_gaps: [] }))) as typeof fetch;
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('a[href="/deliveries?status=failed"]')).toBeNull();
    expect(container.querySelector('.summary-tile.danger')).toBeNull();
    expect(container.querySelector('.summary-alert')).toBeNull();
  });

  it('reserves the tile and recurring-gap layout while loading and announces it', async () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => {})) as typeof fetch;
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading feedback summary…');
    expect(container.querySelector('.summary-groups')?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelectorAll('.summary-skeleton')).toHaveLength(9);
    expect(container.querySelectorAll('.summary-groups a')).toHaveLength(0);
    expect(container.textContent).toContain('Top recurring open gaps');
    expect(container.querySelector('.recurring-skeleton')).not.toBeNull();
  });

  it('shows only recurring questions in a compact four-column table', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
      total_groups: 2,
      total_events: 4,
      groups_by_status: { open: 2, in_progress: 0 },
      failed_deliveries_last_24h: 0,
      top_open_gaps: [
        { id: 'g1', project: { id: 'p1', name: 'Support', slug: 'support' }, event_type: 'knowledge_gap', representative: { event_id: 'e1', question_excerpt: 'Repeated question' }, tags: [], status: 'open', occurrence_count: 3, first_seen_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-03T00:00:00Z', delivery_summary: { delivered: 0, in_progress: 0, failed: 0 } },
        { id: 'g2', project: { id: 'p1', name: 'Support', slug: 'support' }, event_type: 'knowledge_gap', representative: { event_id: 'e2', question_excerpt: 'One-off question' }, tags: [], status: 'open', occurrence_count: 1, first_seen_at: '2026-01-02T00:00:00Z', last_seen_at: '2026-01-02T00:00:00Z', delivery_summary: { delivered: 0, in_progress: 0, failed: 0 } },
      ],
    }))) as typeof fetch;
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelectorAll('.recurring-table thead th')).toHaveLength(4);
    expect(container.textContent).toContain('Repeated question');
    expect(container.textContent).not.toContain('One-off question');
    const lastSeen = container.querySelector('.recurring-table time')!;
    expect(lastSeen.getAttribute('title')).toBe(new Date('2026-01-03T00:00:00Z').toLocaleString());
    expect(lastSeen.textContent).toMatch(/ago$/);
  });

  it('does not render the old dashboard empty state inside the feedback summary', async () => {
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).not.toContain('No feedback groups yet');
  });
  it('shows the approved first-run empty state and connects to the selected project', async () => {
    const navigate = vi.fn();
    await act(async () => {
      root.render(<FirstRunProvider navigate={navigate}><FirstRunEmpty dashboard navigate={navigate} projectId="p1" /></FirstRunProvider>);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('No feedback yet');
    expect(container.textContent).toContain('Load sample data');
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Connect your own app')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/?project=p1');
  });
  it('labels the summary as covering all projects and asks to drop sample data once real reports exist', async () => {
    await act(async () => {
      root.render(<DashboardSummary navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toBe('/api/v1/admin/groups/summary?sample=auto');
    expect(container.textContent).toContain('Across all projects.');
  });
  it('keeps the first-run checklist when the summary request fails', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ detail: 'unavailable' }), { status: 503 })) as typeof fetch;
    await act(async () => {
      root.render(<FirstRunChecklist projects={[]} navigate={() => {}} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Get your first event in');
  });
});
