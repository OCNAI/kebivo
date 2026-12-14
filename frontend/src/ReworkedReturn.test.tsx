import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { GroupDetail } from './GroupDetail';
import { FollowUp } from './Inbox';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const resolvedAt = '2026-12-10T12:00:00Z';
const groups: Record<string, Record<string, unknown>> = {
  r1: { id: 'r1', status: 'resolved', resolved_at: resolvedAt, reopened: null, reports_since_resolved: 3, merged_since_resolved: 0, occurrence_count: 2, representative: { event_id: 'e1', question: 'Do you ship to Canada?' }, project: { id: 'p1', name: 'Shop' }, event_type: 'knowledge_gap', notes: [], tags: [] },
  n1: { id: 'n1', status: 'open', resolved_at: null, reopened: null, occurrence_count: 1, representative: { event_id: 'e2', question: 'Can you deliver to Canada?' }, project: { id: 'p1', name: 'Shop' }, event_type: 'knowledge_gap', notes: [], tags: [] },
};
const similar: Record<string, unknown[]> = {
  r1: [{ group_id: 'n1', question_excerpt: 'Can you deliver to Canada?', status: 'open', resolved_at: null }],
  n1: [{ group_id: 'r1', question_excerpt: 'Do you ship to Canada?', status: 'resolved', resolved_at: resolvedAt }],
};

describe('a resolved question that came back reworded', () => {
  let root: Root;
  let container: HTMLDivElement;
  let requests: string[];
  let writes: string[];
  beforeEach(() => {
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
    requests = [];
    writes = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      requests.push(url);
      if (init?.method && init.method !== 'GET') writes.push(url);
      const similarMatch = url.match(/\/admin\/groups\/(\w+)\/similar\?since_resolved=true$/);
      if (similarMatch) return new Response(JSON.stringify({ items: similar[similarMatch[1]] }));
      if (url.includes('/admin/groups?')) return new Response(JSON.stringify({ items: [{ id: 'n1', representative: { question_excerpt: 'Can you deliver to Canada?' }, occurrence_count: 1 }], next_cursor: null }));
      const detail = url.match(/\/admin\/groups\/(\w+)$/);
      if (detail) return new Response(JSON.stringify(groups[detail[1]]));
      return new Response(JSON.stringify({ items: [], next_cursor: null }));
    }) as typeof fetch;
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); window.history.replaceState({}, '', '/'); vi.restoreAllMocks(); });

  it('suggests the new question on the resolved group and reviews it in the merge dialog', async () => {
    await act(async () => { root.render(<GroupDetail groupId="r1" navigate={() => {}} />); await tick(); await tick(); });
    const hint = container.querySelector('.returned-suggestion')!;
    expect(hint.textContent).toBe('1 new question since you resolved it might be the same:Can you deliver to Canada? Review');
    expect(container.querySelector('.follow-up')?.textContent).toContain('no exact repeats since');
    // Suggesting is all it does: nothing is written.
    expect(writes).toEqual([]);
    await act(async () => { hint.querySelector('button')!.click(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  });

  it('points a new group at the resolved one, and Review opens the merge dialog there', async () => {
    const navigate = vi.fn();
    await act(async () => { root.render(<GroupDetail groupId="n1" navigate={navigate} />); await tick(); await tick(); });
    const hint = container.querySelector('.returned-suggestion')!;
    expect(hint.textContent).toContain('Similar to a resolved group:Do you ship to Canada?');
    expect(hint.textContent).toContain(`(resolved ${new Date(resolvedAt).toLocaleDateString()})`);
    await act(async () => { hint.querySelector('button')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/inbox/groups/r1?merge=n1');

    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState({}, '', '/inbox/groups/r1?merge=n1');
    await act(async () => { root.render(<GroupDetail groupId="r1" navigate={navigate} />); await tick(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    expect(window.location.search).toBe('');
  });

  it('shows nothing when no new question looks similar', async () => {
    similar.r1 = [];
    try {
      await act(async () => { root.render(<GroupDetail groupId="r1" navigate={() => {}} />); await tick(); await tick(); });
      expect(container.querySelector('.returned-suggestion')).toBeNull();
      expect(requests.some(url => url.endsWith('/admin/groups/r1/similar?since_resolved=true'))).toBe(true);
    } finally { similar.r1 = [{ group_id: 'n1', question_excerpt: 'Can you deliver to Canada?', status: 'open', resolved_at: null }]; }
  });

  it('says no exact repeats, not no new reports, while the project keeps reporting', () => {
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: resolvedAt, reports_since_resolved: 2, project: { id: 'p1' } }} />));
    expect(container.textContent).toContain('no exact repeats since');
    expect(container.textContent).not.toContain('no new reports');
    expect(container.textContent).toContain('This project sent 2 other reports in that time.');
  });
});
