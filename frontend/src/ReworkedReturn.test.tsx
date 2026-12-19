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
  x2: { id: 'x2', status: 'open', resolved_at: null, reopened: null, occurrence_count: 4, representative: { event_id: 'e3', question: 'Is Canada in your shipping zones?' }, project: { id: 'p1', name: 'Shop' }, event_type: 'knowledge_gap', notes: [], tags: [] },
  o1: { id: 'o1', status: 'open', resolved_at: null, reopened: null, occurrence_count: 1, representative: { event_id: 'e4', question: 'Other project question' }, project: { id: 'p2', name: 'Other' }, event_type: 'knowledge_gap', notes: [], tags: [] },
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
    expect(hint.textContent).toBe('1 new question since you resolved this might be the same:Can you deliver to Canada? Review');
    // The header line agrees with the list under it, as the inbox row does.
    expect(container.querySelector('.follow-up')?.textContent).toMatch(/^Resolved .+ · 1 similar question since/);
    expect(container.querySelector('.follow-up')?.textContent).not.toContain('no exact repeats');
    // Suggesting is all it does: nothing is written.
    expect(writes).toEqual([]);
    await act(async () => { hint.querySelector('button')!.click(); await tick(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  });

  it('points a new group at the resolved one, and Review opens the merge dialog there', async () => {
    const navigate = vi.fn();
    await act(async () => { root.render(<GroupDetail groupId="n1" navigate={navigate} />); await tick(); await tick(); });
    const hint = container.querySelector('.returned-suggestion')!;
    expect(hint.textContent).toContain('Similar to a resolved group:Do you ship to Canada?');
    expect(hint.textContent).toContain('(resolved');
    expect(hint.querySelector('time')?.dateTime).toBe(resolvedAt);
    expect(hint.querySelector('time')?.textContent).toBeTruthy();
    await act(async () => { hint.querySelector('button')!.click(); });
    expect(navigate).toHaveBeenCalledWith('/inbox/groups/r1?merge=n1');

    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState({}, '', '/inbox/groups/r1?merge=n1');
    await act(async () => { root.render(<GroupDetail groupId="r1" navigate={navigate} />); await tick(); await tick(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    expect(window.location.search).toBe('');
  });

  const openFromLink = async (source: string) => {
    window.history.replaceState({}, '', `/inbox/groups/r1?merge=${source}`);
    await act(async () => { root.render(<GroupDetail groupId="r1" navigate={() => {}} />); await tick(); await tick(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    const confirm = [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Confirm merge')!;
    return { dialog, confirm };
  };

  it('lists a linked group that the 50-row page left out, and merges only what it shows', async () => {
    const { dialog, confirm } = await openFromLink('x2');
    const boxes = [...dialog.querySelectorAll<HTMLLabelElement>('label:has(input[type="checkbox"])')];
    expect(boxes.map(label => [label.textContent, label.querySelector('input')!.checked])).toEqual([
      ['Is Canada in your shipping zones? (4 reports)', true],
      ['Can you deliver to Canada? (1 report)', false],
    ]);
    await act(async () => { confirm.click(); await tick(); });
    const merge = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => String(url).endsWith('/admin/groups/r1/merge'))!;
    expect(JSON.parse(String(merge[1]!.body))).toEqual({ source_group_ids: ['x2'] });
  });

  it('selects nothing when the linked group is missing or not mergeable here', async () => {
    for (const source of ['o1', 'gone', 'r1']) {
      const { dialog, confirm } = await openFromLink(source);
      expect([...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(box => box.checked)).toEqual([false]);
      expect(confirm.disabled).toBe(true);
      act(() => root.unmount());
      root = createRoot(container);
    }
    expect(writes).toEqual([]);
  });

  it('keeps a linked id inside the group path when it looks like a path', async () => {
    const base = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input, init) => String(input).includes('%2F') ? (requests.push(String(input)), new Response('{}', { status: 404 })) : base(input, init)) as typeof fetch;
    const { dialog } = await openFromLink('x2%2Fmerge');
    expect(requests).toContain('/api/v1/admin/groups/x2%2Fmerge');
    expect(requests.some(url => url.endsWith('/admin/groups/x2/merge'))).toBe(false);
    expect([...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(box => box.checked)).toEqual([false]);
  });

  it('keeps a ticked group listed when a search hides it', async () => {
    await act(async () => { root.render(<GroupDetail groupId="r1" navigate={() => {}} />); await tick(); await tick(); });
    await act(async () => { [...container.querySelectorAll('button')].find(b => b.textContent === 'Merge groups')!.click(); await tick(); await tick(); });
    const dialog = container.querySelector('[role="dialog"]')!;
    await act(async () => { dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    const search = dialog.querySelector<HTMLInputElement>('#merge-search')!;
    const listed = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ items: [], next_cursor: null })));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'zzz');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await tick(); await tick();
    });
    expect(listed).toHaveBeenCalled();
    expect([...dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(box => box.checked)).toEqual([true]);
    expect([...dialog.querySelectorAll('button')].find(b => b.textContent === 'Confirm merge')!.disabled).toBe(false);
  });

  it('shows nothing when no new question looks similar', async () => {
    similar.r1 = [];
    try {
      await act(async () => { root.render(<GroupDetail groupId="r1" navigate={() => {}} />); await tick(); await tick(); });
      expect(container.querySelector('.returned-suggestion')).toBeNull();
      expect(requests.some(url => url.endsWith('/admin/groups/r1/similar?since_resolved=true'))).toBe(true);
    } finally { similar.r1 = [{ group_id: 'n1', question_excerpt: 'Can you deliver to Canada?', status: 'open', resolved_at: null }]; }
  });

  it('counts similar questions since the resolve instead of saying no exact repeats', () => {
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: resolvedAt, reports_since_resolved: 2, similar_since_resolved: 1, project: { id: 'p1' } }} />));
    expect(container.querySelector('.follow-up > span')?.textContent).toMatch(/^Resolved .+ · 1 similar question since$/);
    expect(container.textContent).not.toContain('no exact repeats');
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: new Date().toISOString(), reports_since_resolved: null, similar_since_resolved: 2, project: { id: 'p1' } }} />));
    expect(container.querySelector('.follow-up > span')?.textContent).toMatch(/· 2 similar questions since$/);
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: new Date().toISOString(), reports_since_resolved: 0, similar_since_resolved: 1, project: { id: 'p1' } }} />));
    expect(container.textContent).toMatch(/· 1 similar question since$/);
    expect(container.textContent).not.toContain('Check the integration');
  });

  it('takes the inbox count from the list, without a request per row', async () => {
    const { Inbox } = await import('./Inbox');
    globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes('/admin/groups?')) return new Response(JSON.stringify({ next_cursor: null, items: [
        { ...groups.r1, representative: { event_id: 'e1', question_excerpt: 'Do you ship to Canada?' }, project: { id: 'p1', name: 'Shop', slug: 'shop' }, similar_since_resolved: 1, tags: [], first_seen_at: resolvedAt, last_seen_at: resolvedAt, delivery_summary: { delivered: 0, in_progress: 0, failed: 0 } },
        { ...groups.r1, id: 'r2', representative: { event_id: 'e5', question_excerpt: 'Where is the API schema?' }, project: { id: 'p1', name: 'Shop', slug: 'shop' }, similar_since_resolved: 0, tags: [], first_seen_at: resolvedAt, last_seen_at: resolvedAt, delivery_summary: { delivered: 0, in_progress: 0, failed: 0 } },
      ] }));
      return new Response(JSON.stringify({ items: [], next_cursor: null }));
    }) as typeof fetch;
    window.history.replaceState({}, '', '/inbox');
    await act(async () => { root.render(<Inbox path="/inbox" navigate={() => {}} />); await tick(); await tick(); });
    const rows = [...container.querySelectorAll('tbody tr .follow-up > span:first-child')].map(row => row.textContent);
    expect(rows[0]).toMatch(/^Resolved .+ · 1 similar question since$/);
    expect(rows[1]).toMatch(/^Resolved .+, no exact repeats since$/);
    expect(requests.some(url => url.includes('/similar'))).toBe(false);
  });

  it('says no exact repeats, not no new reports, while the project keeps reporting', () => {
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: resolvedAt, reports_since_resolved: 2, similar_since_resolved: 0, project: { id: 'p1' } }} />));
    expect(container.textContent).toContain('no exact repeats since');
    expect(container.textContent).not.toContain('no new reports');
    expect(container.textContent).toContain('This project sent 2 other reports in that time.');
  });

  it('claims nothing about repeats on a row the list did not search', () => {
    act(() => root.render(<FollowUp group={{ status: 'resolved', resolved_at: resolvedAt, reports_since_resolved: 2, project: { id: 'p1' } }} />));
    expect(container.querySelector('.follow-up > span')?.textContent).toMatch(/^Resolved .+$/);
    expect(container.textContent).not.toMatch(/no (new|exact)|similar|·/);
    expect(container.textContent).toContain('This project sent 2 other reports in that time.');
  });
});
