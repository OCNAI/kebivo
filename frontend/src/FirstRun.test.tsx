import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstRunEmpty, FirstRunNotice, FirstRunProvider, SETUP_PLAIN_NOTICE, SETUP_SAMPLE_NOTICE, SetupPage, takeSetupTokenFromLocation } from './FirstRun';
import { setCsrfToken } from './api';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('first run setup', () => {
  let root: Root;
  let host: HTMLDivElement;
  beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); setCsrfToken(null); globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

  it('clears the setup fragment before returning the in-memory token', () => {
    history.replaceState({}, '', '/setup?keep=yes#token=secret-value');
    const replace = vi.spyOn(history, 'replaceState');
    expect(takeSetupTokenFromLocation()).toBe('secret-value');
    expect(replace).toHaveBeenCalledWith({}, '', '/setup?keep=yes');
    expect(location.hash).toBe('');
    expect(location.search).toBe('?keep=yes');
  });

  it('renders the form, validates both fields, and keeps a sample failure out of setup failure', async () => {
    const onSuccess = vi.fn();
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input);
      if (path.endsWith('/auth/setup') && init?.method === 'GET') return new Response(JSON.stringify({ required: true }));
      if (path.endsWith('/auth/setup')) return new Response(JSON.stringify({ admin: { id: 'a', email: 'person@example.com' }, csrf_token: 'csrf' }));
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ detail: 'temporary failure' }), { status: 500 });
      return new Response('{}');
    }) as typeof fetch;
    await act(async () => { root.render(<SetupPage token="memory-only" onSuccess={onSuccess} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.textContent).toContain('Create your administrator account');
    expect(host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1].checked).toBe(true);
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(host.textContent).toContain('Fix 2 problems to continue.');
    expect(host.textContent).toContain('Enter a valid email address.');
    expect(host.textContent).toContain('Use at least 12 characters.');
    await act(async () => {
      const email = host.querySelector<HTMLInputElement>('#setup-email')!, password = host.querySelector<HTMLInputElement>('#setup-password')!;
      setInput(email, 'person@example.com'); setInput(password, 'correct horse battery');
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(onSuccess).toHaveBeenCalledWith({ id: 'a', email: 'person@example.com' }, 'csrf', false, true);
  });

  it('shows the invalid-link card when the server rejects the token', async () => {
    globalThis.fetch = vi.fn(async (_input, init) => init?.method === 'POST'
      ? new Response(JSON.stringify({ detail: 'Invalid or expired setup link' }), { status: 403 })
      : new Response(JSON.stringify({ required: true }))) as typeof fetch;
    await act(async () => { root.render(<SetupPage token="memory-only" onSuccess={() => {}} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    const email = host.querySelector<HTMLInputElement>('#setup-email')!, password = host.querySelector<HTMLInputElement>('#setup-password')!;
    await act(async () => {
      setInput(email, 'person@example.com'); setInput(password, 'correct horse battery');
      host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(host.textContent).toContain("This setup link doesn't work");
    expect(host.textContent).toContain('Just reloaded this page?');
  });

  it('offers Retry when setup is unreachable and shows the already-set-up state after recovery', async () => {
    let attempts = 0;
    globalThis.fetch = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('offline');
      return new Response(JSON.stringify({ required: false }));
    }) as typeof fetch;
    await act(async () => { root.render(<SetupPage token={null} onSuccess={() => {}} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.textContent).toContain("Couldn't reach Kebivo");
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Retry')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.textContent).toContain('This server is already set up');
  });
});

describe('sample banner removal', () => {
  let root: Root;
  let host: HTMLDivElement;
  const originalShowModal = HTMLDialogElement.prototype.showModal;
  const originalClose = HTMLDialogElement.prototype.close;
  beforeEach(() => {
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  });
  afterEach(() => {
    act(() => root.unmount()); host.remove(); globalThis.fetch = originalFetch; vi.restoreAllMocks();
    HTMLDialogElement.prototype.showModal = originalShowModal; HTMLDialogElement.prototype.close = originalClose;
  });

  it('opens confirmation, supports Keep it, and removes through the API', async () => {
    let present = true;
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input), method = init?.method ?? 'GET'; calls.push(`${method} ${path}`);
      if (path.endsWith('/admin/sample-data') && method === 'GET') return new Response(JSON.stringify({ present, has_real_events: false, has_real_projects: false }));
      if (path.endsWith('/admin/sample-data') && method === 'DELETE') { present = false; return new Response(null, { status: 204 }); }
      return new Response('{}');
    }) as typeof fetch;
    const navigate = vi.fn();
    await act(async () => { root.render(<FirstRunProvider navigate={navigate}><header>Nav</header><FirstRunNotice /><main><h1 tabIndex={-1}>Inbox</h1></main></FirstRunProvider>); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('.sample-banner')?.textContent).toBe('Sample data.Connect your own appRemove');
    const remove = host.querySelector<HTMLButtonElement>('.sample-banner button[aria-label="Remove sample data"]')!;
    expect(remove.textContent).toBe('Remove');
    await act(async () => { remove.click(); });
    expect(host.querySelector('dialog')?.hasAttribute('open')).toBe(true);
    await act(async () => { host.querySelector<HTMLButtonElement>('dialog button')!.click(); });
    expect(host.querySelector('dialog')?.hasAttribute('open')).toBe(false);
    await act(async () => { remove.click(); });
    const destructive = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find(button => button.textContent === 'Remove sample data')!;
    await act(async () => { destructive.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(calls).toContain('DELETE /api/v1/admin/sample-data');
    expect(navigate).toHaveBeenCalledWith('/inbox');
    expect(host.querySelector('.sample-banner')).toBeNull();
    expect(host.textContent).toContain('Sample data removed.');
    expect(host.querySelector('header')!.compareDocumentPosition(host.querySelector('[role=status]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });


  it('waits for the sample check so the banner does not push the page down', async () => {
    let answer: (response: Response) => void = () => {};
    globalThis.fetch = vi.fn(() => new Promise<Response>(resolve => { answer = resolve; })) as typeof fetch;
    await act(async () => { root.render(<FirstRunProvider navigate={() => {}}><main><h1 tabIndex={-1}>Page</h1></main></FirstRunProvider>); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('main')).toBeNull();
    await act(async () => { answer(new Response(JSON.stringify({ present: true, has_real_events: false, has_real_projects: false }))); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('.sample-banner')).not.toBeNull();
    expect(host.querySelector('main')?.textContent).toBe('Page');
    expect(document.activeElement).toBe(host.querySelector('main h1'));
  });

  it('shows the page after the timeout when the sample-data check never settles', async () => {
    vi.useFakeTimers();
    try {
      globalThis.fetch = vi.fn((input, init) => {
        const path = String(input);
        if (path.endsWith('/admin/sample-data')) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
        if (path.endsWith('/admin/groups/summary')) return Promise.resolve(new Response(JSON.stringify({ total_events: 0 })));
        return Promise.resolve(new Response('{}'));
      }) as typeof fetch;
      await act(async () => { root.render(<FirstRunProvider navigate={() => {}}><main><h1>Dashboard</h1><FirstRunEmpty dashboard navigate={() => {}} /></main></FirstRunProvider>); await vi.advanceTimersByTimeAsync(100); });
      expect(host.textContent).not.toContain('Dashboard');
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(host.textContent).toContain('Dashboard');
      expect(host.textContent).not.toContain('Loading sample data options…');
      expect([...host.querySelectorAll('button')].some(button => button.textContent === 'Load sample data')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the sample action available when sample status cannot be fetched', async () => {
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/admin/sample-data')) throw new Error('offline');
      if (path.endsWith('/admin/groups/summary')) return new Response(JSON.stringify({ total_events: 0 }));
      return new Response('{}');
    }) as typeof fetch;
    await act(async () => { root.render(<FirstRunProvider navigate={() => {}}><main><h1>Dashboard</h1><FirstRunEmpty dashboard navigate={() => {}} /></main></FirstRunProvider>); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect([...host.querySelectorAll<HTMLButtonElement>('button')].some(button => button.textContent === 'Load sample data')).toBe(true);
  });

  it('turns the post-setup notice into the next steps, with or without sample data', async () => {
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ present: true, has_real_events: false, has_real_projects: false }));
      if (path.includes('/admin/groups?')) {
        const q = new URL(path, 'http://x').searchParams.get('q');
        const ids: Record<string, string> = { 'Do you ship to Canada?': 'g-canada', 'Can I return sale items?': 'g-wrong', 'How do I update the address on an order I already placed?': 'g-reworded' };
        return new Response(JSON.stringify({ items: q && ids[q] ? [{ id: ids[q], representative: { question_excerpt: q } }] : [] }));
      }
      return new Response('{}');
    }) as typeof fetch;
    const navigate = vi.fn();
    await act(async () => { root.render(<FirstRunProvider navigate={navigate}><FirstRunNotice /></FirstRunProvider>); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { window.dispatchEvent(new CustomEvent('first-run-notice', { detail: SETUP_SAMPLE_NOTICE })); await new Promise(resolve => setTimeout(resolve, 0)); });
    const notice = host.querySelector('.sample-announcement')!;
    expect(notice.textContent).toBe("Sample data loaded. Open Do you ship to Canada? to see seven reports collapse into one, then Connect your own app when you're ready. Also see a wrong answer and a reworded repeat.");
    const links = [...notice.querySelectorAll('a')];
    expect(links.map(link => link.getAttribute('href'))).toEqual(['/inbox/groups/g-canada', '/?create=1', '/inbox/groups/g-wrong', '/inbox/groups/g-reworded']);
    await act(async () => { links[1].click(); });
    expect(navigate).toHaveBeenCalledWith('/?create=1');
    expect(host.querySelector('.sample-announcement')).toBeNull();
    await act(async () => { window.dispatchEvent(new CustomEvent('first-run-notice', { detail: SETUP_PLAIN_NOTICE })); });
    expect(host.querySelector('.sample-announcement')!.textContent).toBe('Account created. Connect your own app to send your first report.');
    expect(host.querySelector('.sample-announcement a')!.getAttribute('href')).toBe('/?create=1');
  });

  it('drops a sample next-step link when its group is missing, without an error', async () => {
    globalThis.fetch = vi.fn(async input => {
      const path = String(input);
      if (path.endsWith('/admin/sample-data')) return new Response(JSON.stringify({ present: true, has_real_events: false, has_real_projects: false }));
      if (path.includes('/admin/groups?')) {
        const q = new URL(path, 'http://x').searchParams.get('q');
        if (q === 'Can I return sale items?') return new Response('{"detail":"boom"}', { status: 500 });
        return new Response(JSON.stringify({ items: q === 'Do you ship to Canada?' ? [] : [{ id: 'g-reworded', representative: { question_excerpt: q } }] }));
      }
      return new Response('{}');
    }) as typeof fetch;
    await act(async () => { root.render(<FirstRunProvider navigate={() => {}}><FirstRunNotice /></FirstRunProvider>); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { window.dispatchEvent(new CustomEvent('first-run-notice', { detail: SETUP_SAMPLE_NOTICE })); await new Promise(resolve => setTimeout(resolve, 0)); });
    const notice = host.querySelector('.sample-announcement')!;
    expect(notice.textContent).toBe("Sample data loaded. Open Do you ship to Canada? to see seven reports collapse into one, then Connect your own app when you're ready. Also see a reworded repeat.");
    expect([...notice.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual(['/inbox?q=Do%20you%20ship%20to%20Canada%3F', '/?create=1', '/inbox/groups/g-reworded']);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
