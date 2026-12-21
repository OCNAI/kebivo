import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import projectConfig from '../../config/project.json';
import { ApiError, apiRequest, setCsrfToken } from './api';
import { App, DefaultTagsEditor, McpConnectPanel } from './main';
import { Inbox } from './Inbox';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('frontend toolchain', () => {
  it('reads the display name from shared configuration', () => expect(projectConfig.display_name).toBe('Kebivo'));
});

describe('same-origin API client', () => {
  afterEach(() => { setCsrfToken(null); vi.restoreAllMocks(); });
  it('uses same-origin cookies and keeps CSRF in memory for writes', async () => {
    setCsrfToken('session-csrf');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }));
    await expect(apiRequest<{ status: string }>('/status', { method: 'POST', body: '{}' })).resolves.toEqual({ status: 'ok' });
    const [, init] = fetchMock.mock.calls[0];
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/status');
    expect(init?.credentials).toBe('same-origin');
    expect(new Headers(init?.headers).get('X-CSRF-Token')).toBe('session-csrf');
  });
  it('surfaces useful API errors without trying to parse HTML', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>not found</html>', { status: 404 }));
    await expect(apiRequest('missing')).rejects.toEqual(new ApiError(404, 'Request failed (404)'));
  });
});

describe('authenticated dashboard', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof fetch;
  beforeEach(() => { originalFetch = globalThis.fetch; container = document.createElement('div'); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); globalThis.fetch = originalFetch; setCsrfToken(null); });

  it('signs in through the API, renders the empty state, and logs out through the API', async () => {
    const calls: { path: string; method: string; headers: Headers }[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input); const method = init?.method ?? 'GET'; const headers = new Headers(init?.headers); calls.push({ path, method, headers });
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ detail: 'Authentication required' }), { status: 401 });
      if (path.endsWith('/auth/login')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf1' }), { status: 200 });
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200 });
      if (path.endsWith('/auth/logout')) return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
    }) as typeof fetch;

    await act(async () => { root.render(<App />); await Promise.resolve(); await Promise.resolve(); });
    expect(container.querySelector('#password')).not.toBeNull();
    await act(async () => {
      const form = container.querySelector<HTMLFormElement>('form')!;
      (container.querySelector<HTMLInputElement>('#email')!).value = 'admin@example.org';
      (container.querySelector<HTMLInputElement>('#password')!).value = 'correct horse battery';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('#dashboard-title')?.textContent).toBe('Dashboard');
    expect(container.textContent).toContain('No active projects');
    expect(container.textContent).not.toContain('Ingestion is not available');
    expect(calls.find((call) => call.path.endsWith('/auth/login'))?.method).toBe('POST');
    expect(calls.find((call) => call.path.endsWith('/projects?limit=100'))?.headers.get('X-CSRF-Token')).toBeNull();

    await act(async () => { container.querySelector<HTMLButtonElement>('.account-trigger')?.click(); });
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('.account-menu-panel button')][0]?.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.querySelector('#password')).not.toBeNull();
    expect(calls.find((call) => call.path.endsWith('/auth/logout'))?.headers.get('X-CSRF-Token')).toBe('csrf1');
  });

  it('shows the configured origin in a wrong-origin sign-in response', async () => {
    globalThis.fetch = vi.fn(async input => String(input).endsWith('/auth/session')
      ? new Response(JSON.stringify({ detail: 'Authentication required' }), { status: 401 })
      : new Response(JSON.stringify({ detail: 'Page origin is not in ALLOWED_ORIGINS. Configured origins: https://admin.example.org' }), { status: 403 })) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Configured origins: https://admin.example.org');
  });

  it('reports wrong credentials on sign-in without expiring a session', async () => {
    globalThis.fetch = vi.fn(async input => String(input).endsWith('/auth/session')
      ? new Response(JSON.stringify({ detail: 'Authentication required' }), { status: 401 })
      : new Response(JSON.stringify({ detail: 'Invalid email or password' }), { status: 401 })) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    const expired = vi.fn(); addEventListener('session-expired', expired);
    await act(async () => { container.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    removeEventListener('session-expired', expired);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Wrong email or password.');
    expect(document.activeElement).toBe(container.querySelector('#email'));
    expect(expired).not.toHaveBeenCalled();
  });

  it('shows how long to wait when sign-in is throttled', async () => {
    globalThis.fetch = vi.fn(async input => String(input).endsWith('/auth/session')
      ? new Response(JSON.stringify({ detail: 'Authentication required' }), { status: 401 })
      : new Response(JSON.stringify({ detail: 'Too many login attempts. Try again in 840 seconds.' }), { status: 429, headers: { 'Retry-After': '840' } })) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Too many sign-in attempts. Try again in 14 minutes.');
  });

  it('does not re-select the ?project= project after the session expires', async () => {
    const calls: string[] = [];
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null, settings: {}, tags: [], created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
    globalThis.fetch = vi.fn(async input => {
      const path = String(input); calls.push(path);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [project], next_cursor: null }));
      if (path.endsWith('/projects/p1')) return new Response(JSON.stringify(project));
      if (path.includes('/projects/p1/')) return new Response(JSON.stringify({ items: [] }));
      return new Response('{}');
    }) as typeof fetch;
    const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    history.replaceState({}, '', '/?project=p1');
    await act(async () => { root.render(<App />); });
    await settle();
    expect(calls.some(path => path.includes('/projects/p1'))).toBe(true);
    const before = calls.filter(path => path.includes('/projects/p1')).length;
    await act(async () => { window.dispatchEvent(new Event('session-expired')); });
    await settle();
    expect(container.querySelector('#password')).not.toBeNull();
    expect(calls.filter(path => path.includes('/projects/p1')).length).toBe(before);
    history.replaceState({}, '', '/');
  });

  it('derives the new project slug from the name until the slug is edited', async () => {
    const posts: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects') && init?.method === 'POST') { posts.push(String(init.body)); return new Response(JSON.stringify({ detail: 'stop' }), { status: 422 }); }
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      if (path.includes('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: 3, total_groups: 1 }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Select a project');
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'New project')!.click(); });
    const setValue = (input: HTMLInputElement, value: string) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); };
    const name = container.querySelector<HTMLInputElement>('#project-name')!, slug = () => container.querySelector<HTMLInputElement>('#project-slug')!;
    const more = container.querySelector<HTMLDetailsElement>('.project-form details.more-options')!;
    expect(more.open).toBe(false);
    expect(more.contains(slug()) && more.contains(container.querySelector('#project-description')) && more.contains(container.querySelector('#deduplication-mode'))).toBe(true);
    await act(async () => { setValue(name, 'Support bot'); });
    expect(slug().value).toBe('support-bot');
    expect(container.querySelector('#name-help')?.textContent).toBe('Slug: support-bot. You can change it and the defaults under More options.');
    expect(container.querySelector('#slug-help')?.textContent).toBe('Lowercase letters, numbers, and internal hyphens. From the name: support-bot');
    await act(async () => { setValue(name, '  Café FAQ: v2!  '); });
    expect(slug().value).toBe('cafe-faq-v2');
    await act(async () => { setValue(name, 'Łódź Straße Ørsted'); });
    expect(slug().value).toBe('lodz-strasse-orsted');
    await act(async () => { setValue(name, '日本語'); });
    expect(slug().value).toBe('');
    expect(container.querySelector('#slug-help')?.textContent).toBe("Lowercase letters, numbers, and internal hyphens. Can't make one from this name. Type a slug.");
    expect(more.open).toBe(true);
    await act(async () => { setValue(slug(), 'faq'); });
    await act(async () => { setValue(name, 'Something else'); });
    expect(slug().value).toBe('faq');
    expect(container.querySelector('#slug-help')?.textContent).toBe('Lowercase letters, numbers, and internal hyphens.');
    await act(async () => { container.querySelector<HTMLFormElement>('.project-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(JSON.parse(posts[0])).toMatchObject({ slug: 'faq', description: null, settings: { corrections: { enabled: false }, deduplication: { mode: 'exact' } } });
  });

  it('hides the Select a project panel while the first-run checklist shows', async () => {
    globalThis.fetch = vi.fn(async (input) => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      if (path.includes('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: 0, total_groups: 0 }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Get your first event in');
    expect(container.textContent).not.toContain('Select a project');
  });

  it('loads seeded projects into the Dashboard after first-run setup', async () => {
    const sampleProject = { id: 'sample-p', name: 'Sample support', slug: 'sample-support', description: null, is_active: true, archived_at: null, is_sample: true, settings: { corrections: { enabled: false }, deduplication: { mode: 'disabled' } }, tags: [], created_at: '', updated_at: '' };
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ detail: 'Authentication required' }), { status: 401 });
      if (path.endsWith('/auth/setup') && init?.method !== 'POST') return new Response(JSON.stringify({ required: true }));
      if (path.endsWith('/auth/setup')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/admin/sample-data') && init?.method === 'POST') return new Response(JSON.stringify({ present: true }));
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ present: true, has_real_events: false, has_real_projects: false }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [sampleProject], next_cursor: null }));
      if (path.includes('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: 1, total_groups: 1 }));
      if (path.includes('/admin/groups?')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/setup#token=setup-secret');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => {
      const email = container.querySelector<HTMLInputElement>('#setup-email')!, password = container.querySelector<HTMLInputElement>('#setup-password')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(email, 'admin@example.org'); email.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(password, 'correct horse battery'); password.dispatchEvent(new Event('input', { bubbles: true }));
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('Sample support');
    await act(async () => { container.querySelector<HTMLAnchorElement>('.top-nav a[href="/"]')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Sample support');
    expect(container.querySelector('.sample')).not.toBeNull();
  });

  it('refreshes Dashboard projects after sample load and removal events', async () => {
    let samplePresent = false;
    const sampleProject = { id: 'sample-p', name: 'Sample support', slug: 'sample-support', description: null, is_active: true, archived_at: null, is_sample: true, settings: { corrections: { enabled: false }, deduplication: { mode: 'disabled' } }, tags: [], created_at: '', updated_at: '' };
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: samplePresent ? [sampleProject] : [], next_cursor: null }));
      if (path.endsWith('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: samplePresent ? 1 : 0, total_groups: samplePresent ? 1 : 0 }));
      if (path.endsWith('/admin/sample-data') && init?.method === 'POST') { samplePresent = true; return new Response(JSON.stringify({ present: true })); }
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ present: samplePresent, has_real_events: false, has_real_projects: false }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect([...container.querySelectorAll<HTMLButtonElement>('button')].some(button => button.textContent === 'Load sample data')).toBe(true);
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load sample data')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Sample support');
    samplePresent = false;
    await act(async () => { window.dispatchEvent(new Event('sample-data-refresh')); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain('Sample support');
  });

  it('clears a selected sample project and shows the empty state after banner removal', async () => {
    const originalShowModal = HTMLDialogElement.prototype.showModal, originalClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
    let samplePresent = true;
    const sampleProject = { id: 'sample-p', name: 'Sample support', slug: 'sample-support', description: null, is_active: true, archived_at: '2026-11-11T00:00:00Z', is_sample: true, settings: { corrections: { enabled: false }, deduplication: { mode: 'disabled' } }, tags: [], created_at: '', updated_at: '' };
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100&include_archived=true')) return new Response(JSON.stringify({ items: samplePresent ? [sampleProject] : [], next_cursor: null }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      if (path.endsWith('/projects/sample-p')) return new Response(JSON.stringify(sampleProject));
      if (path.endsWith('/admin/sample-data') && init?.method === 'DELETE') { samplePresent = false; return new Response(JSON.stringify({ present: false })); }
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ present: samplePresent, has_real_events: false, has_real_projects: false }));
      if (path.includes('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: samplePresent ? 1 : 0, total_groups: samplePresent ? 1 : 0 }));
      if (path.includes('/admin/groups?')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLInputElement>('.archived-toggle input')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Sample support');
    await act(async () => { container.querySelector<HTMLAnchorElement>('.top-nav a[href="/inbox"]')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.sample-banner button[aria-label="Remove sample data"]')!.click(); });
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(button => button.textContent === 'Remove sample data')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLAnchorElement>('.top-nav a[href="/"]')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).not.toContain('Sample support');
    expect(container.textContent).toContain('Load sample data');
    expect(container.textContent).toContain('Connect your own app');
    HTMLDialogElement.prototype.showModal = originalShowModal;
    HTMLDialogElement.prototype.close = originalClose;
  });

  it.each([false, true])('keeps archived project details selected (sample: %s) without repeating the session check', async (is_sample) => {
    const originalConfirm = window.confirm;
    window.confirm = vi.fn(() => true);
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null as string | null, is_sample, settings: { corrections: { enabled: false }, deduplication: { mode: 'exact' } }, tags: [], created_at: '', updated_at: '' };
    let archivedAt: string | null = null;
    let sessionRequests = 0;
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/auth/session')) { sessionRequests++; return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' })); }
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: archivedAt ? [] : [project], next_cursor: null }));
      if (path.endsWith('/projects/p1/archive')) { archivedAt = '2026-11-11T00:00:00Z'; return new Response(JSON.stringify({ ...project, archived_at: archivedAt })); }
      if (path.endsWith('/projects/p1')) return new Response(JSON.stringify({ ...project, archived_at: archivedAt }));
      if (path.endsWith('/projects/p1/tokens')) return new Response(JSON.stringify({ items: [] }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Archive')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('#project-detail-title')?.textContent).toContain('Support');
    expect([...container.querySelectorAll<HTMLButtonElement>('button')].some(button => button.textContent === 'Restore')).toBe(true);
    expect(sessionRequests).toBe(1);
    window.confirm = originalConfirm;
  });

  it('keeps archived projects in the list after sample refresh when Show archived is on', async () => {
    const archivedProject = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: '2026-11-11T00:00:00Z', settings: {}, tags: [], created_at: '', updated_at: '' };
    const projectUrls: string[] = [];
    globalThis.fetch = vi.fn(async input => {
      const path = String(input); projectUrls.push(path);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100&include_archived=true')) return new Response(JSON.stringify({ items: [archivedProject], next_cursor: null }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    const archivedToggle = container.querySelector<HTMLInputElement>('.archived-toggle input')!;
    await act(async () => { archivedToggle.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { window.dispatchEvent(new Event('sample-data-refresh')); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain('Support');
    expect(projectUrls.filter(path => path.includes('/projects?limit=100')).slice(-2)).toEqual([
      '/api/v1/projects?limit=100&include_archived=true',
      '/api/v1/projects?limit=100&include_archived=true',
    ]);
  });

  it('clears an archived sample selection when Show archived is turned off', async () => {
    const archivedSample = { id: 'sample-p', name: 'Sample support', slug: 'sample-support', description: null, is_active: true, archived_at: '2026-11-11T00:00:00Z', is_sample: true, settings: {}, tags: [], created_at: '', updated_at: '' };
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100&include_archived=true')) return new Response(JSON.stringify({ items: [archivedSample], next_cursor: null }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [], next_cursor: null }));
      if (path.endsWith('/projects/sample-p')) return new Response(JSON.stringify(archivedSample));
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/');
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLInputElement>('.archived-toggle input')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('#project-detail-title')?.textContent).toContain('Sample support');
    await act(async () => { container.querySelector<HTMLInputElement>('.archived-toggle input')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('#project-detail-title')).toBeNull();
  });

  it('identifies project correction policy separately from token scope', async () => {
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null, settings: { corrections: { enabled: false }, deduplication: { mode: 'disabled' as const } }, tags: [], created_at: '', updated_at: '' };
    const writes: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/projects/p1') && init?.method === 'PATCH') { writes.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ ...project, settings: JSON.parse(String(init.body)).settings }), { status: 200 }); }
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }), { status: 200 });
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [project], next_cursor: null }), { status: 200 });
      if (path.endsWith('/projects/p1')) return new Response(JSON.stringify(project), { status: 200 });
      if (path.endsWith('/tokens')) return new Response(JSON.stringify({ items: [] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')?.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Edit')?.click(); });
    const mode = container.querySelector<HTMLSelectElement>('#deduplication-mode')!;
    expect(mode.value).toBe('disabled');
    expect([...mode.options].find(option => option.value === 'semantic')?.disabled).toBe(true);
    mode.value = 'exact';
    await act(async () => { mode.dispatchEvent(new Event('change', { bubbles: true })); container.querySelector<HTMLFormElement>('.project-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(writes[0].settings).toMatchObject({ deduplication: { mode: 'exact' } });
    expect(container.textContent).toContain('Corrections policy');
    expect(container.textContent).toContain('feedback:correction');
    expect(container.textContent).toContain('project policy above controls');
  });
  async function renderTokenForm() {
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null, settings: { corrections: { enabled: true }, deduplication: { mode: 'exact' as const } }, tags: [], created_at: '', updated_at: '' };
    const created: { scopes: string[] }[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/tokens') && init?.method === 'POST') { created.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ id: 't1', token: 'kebivo_pt_x', scopes: ['gaps:read'] }), { status: 201 }); }
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }), { status: 200 });
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [project], next_cursor: null }), { status: 200 });
      if (path.endsWith('/projects/p1')) return new Response(JSON.stringify(project), { status: 200 });
      if (path.endsWith('/tokens')) return new Response(JSON.stringify({ items: [] }), { status: 200 });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')?.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    container.querySelector<HTMLInputElement>('#token-name')!.value = 'Nightly report';
    const check = (name: string, checked: boolean) => { container.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.checked = checked; };
    const submit = () => act(async () => { container.querySelector<HTMLFormElement>('.token-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise((resolve) => setTimeout(resolve, 0)); });
    return { created, check, submit };
  }
  it('creates a gaps:read-only token when feedback:gap is turned off', async () => {
    const { created, check, submit } = await renderTokenForm();
    expect(container.querySelector<HTMLInputElement>('input[name="gap-scope"]')!.checked).toBe(true);
    check('gap-scope', false); check('read-scope', true);
    await submit();
    expect(created).toEqual([{ name: 'Nightly report', scopes: ['gaps:read'] }]);
  });
  it('warns only while both gap reporting and gap reading are selected', async () => {
    await renderTokenForm();
    const gap = container.querySelector<HTMLInputElement>('input[name="gap-scope"]')!;
    const read = container.querySelector<HTMLInputElement>('input[name="read-scope"]')!;
    const warning = () => container.querySelector('.token-form [role="status"]');
    expect(warning()).toBeNull();
    await act(async () => { read.click(); });
    expect(warning()?.textContent).toBe('This token can report and read gaps. Use separate tokens.');
    await act(async () => { gap.click(); });
    expect(warning()).toBeNull();
    await act(async () => { gap.click(); });
    expect(warning()).not.toBeNull();
    await act(async () => { read.click(); });
    expect(warning()).toBeNull();
  });
  it('blocks token creation without a scope or with feedback:correction alone', async () => {
    const { created, check, submit } = await renderTokenForm();
    check('gap-scope', false);
    await submit();
    expect(container.textContent).toContain('Choose at least one scope.');
    expect(container.querySelector('.token-form [role="alert"]')?.textContent).toBe('Choose at least one scope.');
    expect(container.querySelector('.dashboard > [role="alert"]')).toBeNull();
    check('correction-scope', true);
    await submit();
    expect(container.textContent).toContain('feedback:correction needs feedback:gap.');
    expect(container.querySelector('.token-form [role="alert"]')?.textContent).toBe('feedback:correction needs feedback:gap.');
    expect(created).toEqual([]);
  });
  it('shows the whole new token in a read-only field that selects all on focus', async () => {
    const { submit } = await renderTokenForm();
    await submit();
    const field = container.querySelector<HTMLTextAreaElement>('#new-token')!;
    expect(field.readOnly).toBe(true);
    expect(field.value).toBe('kebivo_pt_x');
    act(() => field.focus());
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, 'kebivo_pt_x'.length]);
    expect(field.nextElementSibling?.textContent).toBe('Copy token');
  });
  it('clears the created notice when a token scope guard error appears', async () => {
    const { check, submit } = await renderTokenForm();
    await submit();
    expect(container.querySelector('.notice')?.textContent).toContain('Token created.');
    check('gap-scope', false);
    check('read-scope', false);
    await submit();
    expect(container.querySelector('.notice')?.textContent).toBe('');
    expect(container.querySelector('.token-form [role="alert"]')?.textContent).toBe('Choose at least one scope.');
  });
  it('preserves semantic deduplication when editing project details', async () => {
    const project = { id: 'p1', name: 'Support', slug: 'support', description: null, is_active: true, archived_at: null, settings: { corrections: { enabled: false }, deduplication: { mode: 'semantic' as const, privacy_acknowledged: true, semantic: { method: 'judge' as const, provider_id: 'provider-1', model: 'gpt-test', candidate_count: 4 } } }, tags: [], created_at: '', updated_at: '' };
    const writes: Record<string, unknown>[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/projects/p1') && init?.method === 'PATCH') { writes.push(JSON.parse(String(init.body))); return new Response(JSON.stringify({ ...project, ...JSON.parse(String(init.body)) })); }
      if (path.endsWith('/auth/session')) return new Response(JSON.stringify({ admin: { id: 'a1', email: 'admin@example.org' }, csrf_token: 'csrf' }));
      if (path.endsWith('/projects?limit=100')) return new Response(JSON.stringify({ items: [project], next_cursor: null }));
      if (path.endsWith('/projects/p1')) return new Response(JSON.stringify(project));
      if (path.endsWith('/tokens')) return new Response(JSON.stringify({ items: [] }));
      return new Response('{}');
    }) as typeof fetch;
    await act(async () => { root.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { container.querySelector<HTMLButtonElement>('.project-choice')?.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { [...container.querySelectorAll('button')].find(button => button.textContent === 'Edit')?.click(); });
    expect(container.querySelector<HTMLSelectElement>('#deduplication-mode')!.value).toBe('semantic');
    await act(async () => {
      const name = container.querySelector<HTMLInputElement>('#project-name')!;
      name.value = 'Support team'; name.dispatchEvent(new Event('input', { bubbles: true }));
      container.querySelector<HTMLFormElement>('.project-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(writes[0]).toMatchObject({ name: 'Support team', settings: { deduplication: project.settings.deduplication } });
  });
  it('keeps focus on an inbox filter when the query string changes', async () => {
    globalThis.fetch=vi.fn(async input=>{const path=String(input);if(path.endsWith('/auth/session'))return new Response(JSON.stringify({admin:{id:'a1',email:'admin@example.org'},csrf_token:'csrf'}));if(path.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[{id:'p1',name:'Support'}]}));if(path.includes('/admin/feedback?'))return new Response(JSON.stringify({items:[],next_cursor:null}));return new Response('{}');}) as typeof fetch;
    history.replaceState({},'', '/');
    await act(async()=>{root.render(<App/>);await new Promise(r=>setTimeout(r,25));});
    await act(async()=>{container.querySelector<HTMLAnchorElement>('.top-nav a[href="/inbox"]')!.click();await new Promise(r=>setTimeout(r,0));});
    const select=container.querySelector<HTMLSelectElement>('select[aria-label="Filter by project"]')!;
    select.focus(); select.value='p1';
    await act(async()=>{select.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,0));});
    expect(document.activeElement).toBe(select);
  });
  it('does not move focus when a project selection changes the page heading', async () => {
    const project={id:'p1',name:'Support',slug:'support',description:null,is_active:true,archived_at:null,settings:{corrections:{enabled:false},deduplication:{enabled:false}},tags:[],created_at:'',updated_at:''};
    globalThis.fetch=vi.fn(async input=>{const path=String(input);if(path.endsWith('/auth/session'))return new Response(JSON.stringify({admin:{id:'a1',email:'admin@example.org'},csrf_token:'csrf'}));if(path.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[project]}));if(path.endsWith('/projects/p1'))return new Response(JSON.stringify(project));if(path.endsWith('/projects/p1/tokens'))return new Response(JSON.stringify({items:[]}));return new Response('{}');}) as typeof fetch;
    history.replaceState({},'', '/');
    await act(async()=>{root.render(<App/>);await new Promise(r=>setTimeout(r,0));});
    const choice=container.querySelector<HTMLButtonElement>('.project-choice')!;
    choice.focus();
    await act(async()=>{choice.click();await new Promise(r=>setTimeout(r,0));});
    expect(document.activeElement).toBe(choice);
  });
});

describe('feedback inbox', () => {
  let container: HTMLDivElement; let root: Root; let originalFetch: typeof fetch;
  beforeEach(() => { originalFetch=globalThis.fetch; container=document.createElement('div'); document.body.append(container); root=createRoot(container); });
  afterEach(() => { act(()=>root.unmount()); container.remove(); globalThis.fetch=originalFetch; });
  it('refreshes project filters and groups after sample removal', async () => {
    let samplePresent = true;
    let projectRequests = 0, groupRequests = 0;
    globalThis.fetch = vi.fn(async input => {
      const url = String(input);
      if (url.endsWith('/projects?limit=100')) { projectRequests++; return new Response(JSON.stringify({ items: samplePresent ? [{ id: 'sample-p', name: 'Sample project', is_sample: true }] : [] })); }
      if (url.includes('/admin/groups?')) { groupRequests++; return new Response(JSON.stringify({ items: [], next_cursor: null })); }
      return new Response('{}');
    }) as typeof fetch;
    history.replaceState({}, '', '/inbox');
    await act(async () => { root.render(<Inbox navigate={() => {}} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('select[aria-label="Filter by project"]')?.textContent).toContain('Sample project');
    samplePresent = false;
    await act(async () => { window.dispatchEvent(new Event('sample-data-refresh')); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(container.querySelector('select[aria-label="Filter by project"]')?.textContent).not.toContain('Sample project');
    expect(projectRequests).toBeGreaterThan(1);
    expect(groupRequests).toBeGreaterThan(1);
  });
  it('maps filters and sort to query parameters and renders open IT groups', async () => {
    const urls:string[]=[];
    const row={id:'g1',project:{id:'p1',name:'Support',slug:'support'},event_type:'knowledge_gap',representative:{event_id:'e1',question_excerpt:'VPN access issue'},tags:[{slug:'it',name:'IT'}],status:'open',occurrence_count:3,first_seen_at:'2026-01-01T00:00:00Z',last_seen_at:'2026-01-02T00:00:00Z',delivery_summary:{delivered:2,in_progress:0,failed:1}};
    globalThis.fetch=vi.fn(async input=>{const url=String(input);urls.push(url);if(url.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[{id:'p1',name:'Support'}]}));if(url.includes('/admin/groups?'))return new Response(JSON.stringify({items:[row],next_cursor:null}));return new Response('{}');}) as typeof fetch;
    history.replaceState({},'', '/inbox?status=open&tag=it&sort=occurrences_desc&project_id=p1&event_type=knowledge_gap&min_occurrences=2&first_seen_from=2026-01-01T00%3A00%3A00Z');
    await act(async()=>{root.render(<Inbox path="/inbox" navigate={url=>history.pushState({},'',url)}/>);await new Promise(r=>setTimeout(r,0));});
    const request=urls.find(url=>url.includes('/admin/groups?'))!;
    for(const value of ['status=open','tag=it','sort=occurrences_desc','project_id=p1','event_type=knowledge_gap','min_occurrences=2','first_seen_from='])expect(request).toContain(value);
    expect(container.textContent).toContain('VPN access issue'); expect(container.textContent).toContain('IT'); expect(container.textContent).toContain('3');
  });
  it('keeps filters when changed and uses same-origin cookie calls without bearer auth', async () => {
    const requests:{url:string;init?:RequestInit}[]=[];
    globalThis.fetch=vi.fn(async(input,init)=>{const url=String(input);requests.push({url,init});if(url.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[]}));if(url.includes('/admin/groups?'))return new Response(JSON.stringify({items:[],next_cursor:null}));return new Response('{}');}) as typeof fetch;
    history.replaceState({},'', '/inbox?status=open&tag=it');
    await act(async()=>{root.render(<Inbox navigate={url=>history.pushState({},'',url)}/>);await new Promise(r=>setTimeout(r,0));});
    await act(async()=>{container.querySelector<HTMLSelectElement>('[aria-label="Sort groups"]')!.value='occurrences_desc';container.querySelector<HTMLSelectElement>('[aria-label="Sort groups"]')!.dispatchEvent(new Event('change',{bubbles:true}));await new Promise(r=>setTimeout(r,0));});
    expect(window.location.search).toContain('status=open');expect(window.location.search).toContain('tag=it');expect(window.location.search).toContain('sort=occurrences_desc');
    expect(requests.every(({url,init})=>url.startsWith('/api/v1/')&&init?.credentials==='same-origin'&&!new Headers(init?.headers).has('Authorization'))).toBe(true);
  });
  it('appends cursor pages without duplicate groups and shows empty state', async () => {
    let attempts=0;
    const row=(id:string)=>({id,project:{id:'p',name:'P',slug:'p'},event_type:'knowledge_gap',representative:{event_id:id,question_excerpt:id},tags:[],status:'open',occurrence_count:1,first_seen_at:'2026-01-01T00:00:00Z',last_seen_at:'2026-01-01T00:00:00Z',delivery_summary:{delivered:0,in_progress:0,failed:0}});
    globalThis.fetch=vi.fn(async input=>{const url=String(input);if(url.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[]}));if(url.includes('/admin/groups?')){attempts++;if(url.includes('cursor=next'))return new Response(JSON.stringify({items:[row('g1'),row('g2')],next_cursor:null}));if(attempts===1)return new Response(JSON.stringify({items:[row('g1')],next_cursor:'next'}));return new Response(JSON.stringify({items:[],next_cursor:null}));}return new Response('{}');}) as typeof fetch;
    history.replaceState({},'', '/inbox');
    await act(async()=>{root.render(<Inbox navigate={()=>{}}/>);await new Promise(r=>setTimeout(r,0));});
    await act(async()=>{Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(button=>button.textContent==='Load more')!.click();await new Promise(r=>setTimeout(r,0));});
    expect(container.textContent).toContain('g2');expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    history.replaceState({},'', '/inbox?tag=missing');
    await act(async()=>{root.render(<Inbox navigate={()=>{}}/>);await new Promise(r=>setTimeout(r,0));});
    expect(container.textContent).toContain('No matching groups');
  });
  it('shows list errors with a working Retry action', async () => {
    let attempts=0;globalThis.fetch=vi.fn(async input=>{const url=String(input);if(url.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[]}));if(url.includes('/admin/groups?')){attempts++;return new Response(attempts===1?'{}':JSON.stringify({items:[],next_cursor:null}),{status:attempts===1?500:200});}return new Response('{}');}) as typeof fetch;
    await act(async()=>{root.render(<Inbox navigate={()=>{}}/>);await new Promise(r=>setTimeout(r,0));});
    expect(container.querySelector('[role="alert"]')).not.toBeNull();await act(async()=>{container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();await new Promise(r=>setTimeout(r,0));});expect(attempts).toBe(2);
  });
  it('shows MCP configuration with policy-dependent correction access and no real token', () => {
    act(()=>root.render(<McpConnectPanel correctionsEnabled={false}/>));
    expect(container.textContent).toContain(`${window.location.origin}/mcp`); expect(container.textContent).toContain('<PROJECT_TOKEN>'); expect(container.textContent).toContain('feedback:gap'); expect(container.textContent).toContain('feedback:correction'); expect(container.textContent).toContain('disabled'); expect(container.textContent).not.toContain('secret-token');
    const config = container.querySelector('pre[aria-labelledby="mcp-config-heading"]')!.textContent!;
    expect(JSON.parse(config).mcpServers.kebivo.type).toBe('http');
    expect(container.querySelector('label[for="mcp-config"]')).toBeNull();
    act(()=>root.render(<McpConnectPanel correctionsEnabled={true}/>)); expect(container.textContent).toContain('enabled');
  });
  it('copies MCP snippets and announces success', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    act(()=>root.render(<McpConnectPanel correctionsEnabled={false}/>));
    await act(async()=>{container.querySelector<HTMLButtonElement>('button')!.click(); await Promise.resolve();});
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"type": "http"'));
    expect(container.querySelector('[role="status"]')?.textContent).toContain('copied to clipboard');
    await act(async()=>{container.querySelectorAll<HTMLButtonElement>('button')[1].click(); await Promise.resolve();});
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('claude mcp add'));
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Claude Code command copied');
  });
  it('returns to sign-in when a group inbox request gets a 401', async () => {
    history.replaceState({},'', '/');
    globalThis.fetch=vi.fn(async input=>{const url=String(input); if(url.endsWith('/auth/session'))return new Response(JSON.stringify({admin:{id:'a1',email:'admin@example.org'},csrf_token:'csrf'})); if(url.endsWith('/projects?limit=100'))return new Response(JSON.stringify({items:[],next_cursor:null})); if(url.endsWith('/admin/groups/summary'))return new Response(JSON.stringify({total_groups:0,total_events:0,groups_by_status:{},failed_deliveries_last_24h:0,top_open_gaps:[]})); if(url.includes('/admin/groups?'))return new Response(JSON.stringify({detail:'Authentication required'}),{status:401}); return new Response('{}');}) as typeof fetch;
    await act(async()=>{root.render(<App/>); await new Promise(r=>setTimeout(r,0));});
    const expired=vi.fn(); addEventListener('session-expired',expired);
    await act(async()=>{container.querySelector<HTMLAnchorElement>('.top-nav a[href="/inbox"]')!.click(); await new Promise(r=>setTimeout(r,0));});
    removeEventListener('session-expired',expired);
    expect(expired).toHaveBeenCalled();
    expect(container.querySelector('#password')).not.toBeNull();
  });
  it('saves default tags and displays normalized slugs and 422 errors', async () => {
    type Project = Parameters<typeof DefaultTagsEditor>[0]['project'];
    const project:Project={id:'p1',name:'Support',slug:'support',description:null,is_active:true,archived_at:null,settings:{},tags:[{id:'t1',name:'Feature Request',slug:'feature-request',is_default:true}],created_at:'',updated_at:''};
    let fail=false; let saved=0; let error='';
    globalThis.fetch=vi.fn(async(_input,init)=>{if(fail)return new Response(JSON.stringify({detail:'tags[0]: unsupported character'}),{status:422}); const submitted=JSON.parse(String(init?.body)) as {tags:string[]}; return new Response(JSON.stringify({...project,tags:submitted.tags.map((name,i)=>({id:String(i),name,slug:name.toLowerCase().replaceAll(' ','-'),is_default:true}))}));}) as typeof fetch;
    await act(async()=>root.render(<DefaultTagsEditor project={project} busy={false} onSaved={()=>{saved++;}} onError={v=>{error=v;}}/>));
    await act(async()=>{container.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); await new Promise(r=>setTimeout(r,0));});
    expect(saved).toBe(1); expect(container.textContent).toContain('feature-request');
    fail=true; await act(async()=>{container.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); await new Promise(r=>setTimeout(r,0));});
    expect(error).toContain('tags[0]: unsupported character');
    expect(container.textContent).not.toContain('Authorization: Bearer');
  });
  it('resets default tags when switching projects and saves to the selected project', async () => {
    type Project = Parameters<typeof DefaultTagsEditor>[0]['project'];
    const projectA:Project={id:'p1',name:'Support',slug:'support',description:null,is_active:true,archived_at:null,settings:{},tags:[{id:'t1',name:'support-only',slug:'support-only',is_default:true}],created_at:'',updated_at:''};
    const projectB:Project={...projectA,id:'p2',name:'Billing',slug:'billing',tags:[{id:'t2',name:'billing-only',slug:'billing-only',is_default:true}]};
    const requests:{url:string;body:unknown}[]=[];
    globalThis.fetch=vi.fn(async(input,init)=>{requests.push({url:String(input),body:JSON.parse(String(init?.body))});return new Response(JSON.stringify(projectB));}) as typeof fetch;
    const renderProject=(project:Project)=><DefaultTagsEditor key={project.id} project={project} busy={false} onSaved={()=>{}} onError={()=>{}}/>;
    await act(async()=>root.render(renderProject(projectA)));
    expect(container.querySelector<HTMLTextAreaElement>('#default-tags')?.value).toBe('support-only');
    await act(async()=>root.render(renderProject(projectB)));
    expect(container.querySelector<HTMLTextAreaElement>('#default-tags')?.value).toBe('billing-only');
    await act(async()=>{container.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,0));});
    expect(requests[0].url).toBe('/api/v1/projects/p2/default-tags');
    expect(requests[0].body).toEqual({tags:['billing-only']});
  });
});

