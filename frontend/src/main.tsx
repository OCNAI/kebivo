import React from 'react';
import { createRoot } from 'react-dom/client';

import projectConfig from '../../config/project.json';
import { ApiError, apiRequest, setCsrfToken } from './api';
import { TOKEN_SCOPES } from './scopes';
import './style.css';
import { Inbox } from './Inbox';
import { Destinations } from './Destinations';
import { Routing } from './Routing';
import { Deliveries } from './Deliveries';
import { DashboardSummary, FirstRunChecklist } from './DashboardSummary';
import { GroupDetail } from './GroupDetail';
import { LlmSettings } from './LlmSettings';
import { GeneralSettings, SettingsNav } from './Settings';
import { ConnectPanel } from './ConnectPanel';
import { exactDate, relativeDate } from './Inbox';
import { CommandBlock, FirstRunEmpty, FirstRunNotice, FirstRunProvider, SampleBadge, SETUP_PLAIN_NOTICE, SETUP_SAMPLE_NOTICE, SetupPage, takeSetupTokenFromLocation, useFirstRun } from './FirstRun';

document.title = projectConfig.display_name;

type Admin = { id: string; email: string };
type Project = {
  id: string; name: string; slug: string; description: string | null; is_active: boolean;
  fallback_destination_id?: string | null;
  is_sample?: boolean; last_real_report_at?: string | null;
  archived_at: string | null; settings: { corrections?: { enabled?: boolean }; deduplication?: Deduplication };
  tags: { id: string; name: string; slug: string; is_default: boolean }[]; created_at: string; updated_at: string;
};
type Deduplication = { mode?: 'disabled' | 'exact' | 'semantic'; enabled?: boolean; privacy_acknowledged?: boolean; semantic?: { method?: 'judge' | 'embeddings'; provider_id?: string; model?: string | null; embedding_model?: string; similarity_threshold?: number; max_scan?: number; candidate_count?: number; min_confidence?: number; timeout_seconds?: number; max_attempts?: number } };
type Token = { id: string; name: string; prefix: string; scopes: string[]; created_at: string; expires_at: string | null; last_used_at: string | null; revoked_at: string | null };
type CreatedToken = Token & { token: string };
const exactHelp = 'Only identical wording is grouped by default: Exact groups identical questions in the same project and event type. Your bot already has a model, so connect it as the judge (Semantic, LLM judge method) to group paraphrases. The embeddings method groups only very close matches by default.';
const date = (value: string | null) => value ? new Date(value).toLocaleDateString() : 'Never';
const DAY_MS = 86400000;

// A quiet inbox can mean the bot stopped reporting, so show when the last real report came in.
function LastRealReport({ at }: { at?: string | null }) {
  return at ? <>Last real report <time dateTime={at} title={exactDate(at)}>{relativeDate(at)}</time></> : <>No real reports yet</>;
}

// An expired token looks like a quiet inbox; warn a week ahead.
function expiryWarning(expiresAt: string) {
  const left = new Date(expiresAt).getTime() - Date.now();
  const days = Math.ceil(left / DAY_MS);
  return left > 7 * DAY_MS ? null : left <= 0 ? 'Expired' : `Expires in ${days} ${days === 1 ? 'day' : 'days'}`;
}
function TokenExpiry({ token }: { token: Token }) {
  if (!token.expires_at) return <>Never</>;
  const warning = token.revoked_at ? null : expiryWarning(token.expires_at);
  return <>{date(token.expires_at)}{warning && <span className="badge expiry-warning">{warning}</span>}</>;
}

function retryWait(seconds: number | null) {
  if (!seconds) return 'Wait a few minutes, then try again.';
  if (seconds < 60) return `Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
  const minutes = Math.ceil(seconds / 60);
  return `Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}

function apiErrorMessage(error: unknown) {
  if (error instanceof ApiError && error.status === 401) return 'Your session has expired. Sign in again to continue.';
  if (error instanceof ApiError && error.status === 429) return `Too many sign-in attempts. ${retryWait(error.retryAfterSeconds)}`;
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

function hasGapReadScopes(form: HTMLFormElement | null) {
  const reads = form?.elements.namedItem('read-scope') as HTMLInputElement | null;
  const reports = form?.elements.namedItem('gap-scope') as HTMLInputElement | null;
  return Boolean(reads?.checked && reports?.checked);
}

function LegacyEventLink({ eventId, navigate }: { eventId: string; navigate: (url: string) => void }) {
  React.useEffect(() => { let active = true; apiRequest<{ group: { id: string } | null }>(`admin/feedback/${encodeURIComponent(eventId)}`).then(event => { if (active && event.group) navigate(`/inbox/groups/${event.group.id}?highlight=${encodeURIComponent(eventId)}`); }).catch(() => { if (active) navigate('/inbox'); }); return () => { active = false; }; }, [eventId, navigate]);
  return <main className="center"><p role="status">Opening feedback group…</p></main>;
}

export function App() {
  const [route, setRoute] = React.useState(location.pathname + location.search + location.hash);
  const routeUrl = new URL(location.origin + route);
  const [setupToken] = React.useState(() => {
    return takeSetupTokenFromLocation();
  });
  const pathname = routeUrl.pathname;
  const createFromBanner = routeUrl.searchParams.get('create') === '1';
  const navigate = React.useCallback((url: string) => { history.pushState({}, '', url); setRoute(location.pathname + location.search + location.hash); window.dispatchEvent(new PopStateEvent('popstate')); }, []);
  const appliedRoute = React.useRef('');
  const [admin, setAdmin] = React.useState<Admin | null>(null);
  const emailInput = React.useRef<HTMLInputElement>(null);
  const [authReady, setAuthReady] = React.useState(false);
  const [projects, setProjects] = React.useState<Project[]>([]);
  const [selected, setSelected] = React.useState<Project | null>(null);
  const selectedRef = React.useRef<Project | null>(null);
  const setSelectedProject = React.useCallback((project: Project | null) => { selectedRef.current = project; setSelected(project); }, []);
  const [tokens, setTokens] = React.useState<Token[]>([]);
  const [createdToken, setCreatedToken] = React.useState<CreatedToken | null>(null);
  const [tokenFormError, setTokenFormError] = React.useState('');
  const [showGapReadWarning, setShowGapReadWarning] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');
  const [showArchived, setShowArchived] = React.useState(false);
  const [editing, setEditing] = React.useState(false);
  // Right after creating a project or a token, the configuration stays folded so the connect steps come first.
  const [compactProjectId, setCompactProjectId] = React.useState<string | null>(null);
  const [checklistShown, setChecklistShown] = React.useState<boolean | null>(null);
  const [setupRequired, setSetupRequired] = React.useState(false);
  const [setupCheckDone, setSetupCheckDone] = React.useState(false);
  React.useEffect(() => { const pop = () => setRoute(location.pathname + location.search + location.hash); const expired = () => { appliedRoute.current = ''; setAdmin(null); setSelectedProject(null); setCsrfToken(null); }; addEventListener('popstate', pop); addEventListener('session-expired', expired); return () => { removeEventListener('popstate', pop); removeEventListener('session-expired', expired); }; }, [setSelectedProject]);
  const adminPresent = Boolean(admin);
  React.useEffect(() => {
    if (!createdToken) return;
    // Keep the one-time token and the connect steps under it in view.
    document.getElementById('new-token-reveal')?.scrollIntoView?.({ block: 'start' });
    document.getElementById('new-token')?.focus({ preventScroll: true });
  }, [createdToken]);
  React.useEffect(() => {
  const page = route.startsWith('/inbox') ? 'Inbox' : route.startsWith('/settings') ? 'Settings' : route.startsWith('/deliveries') ? 'Deliveries' : route.startsWith('/destinations') ? 'Destinations' : selected?.name ?? 'Projects';
    document.title = `${page} · ${projectConfig.display_name}`;
  }, [route, selected?.name]);
  React.useLayoutEffect(() => {
    document.querySelector<HTMLElement>('main h1')?.focus({ preventScroll: true });
  }, [pathname, adminPresent]);

  const refreshProjects = React.useCallback(async (includeArchived = false) => {
    const result = await apiRequest<{ items: Project[]; next_cursor: string | null }>(`projects?limit=100${includeArchived ? '&include_archived=true' : ''}`);
    setProjects(result.items);
    const current = selectedRef.current;
    if (current?.is_sample && (includeArchived || !current.archived_at) && !result.items.some((project) => project.id === current.id)) {
      setSelectedProject(null); setTokens([]); setEditing(false);
    }
  }, [setSelectedProject]);
  React.useEffect(() => { const refresh = () => { void refreshProjects(showArchived).catch((e: unknown) => setError(apiErrorMessage(e))); }; addEventListener('sample-data-refresh', refresh); return () => removeEventListener('sample-data-refresh', refresh); }, [refreshProjects, showArchived]);
  const selectProject = React.useCallback(async (project: Project) => {
    setError(''); setNotice(''); setCreatedToken(null); setTokenFormError(''); setShowGapReadWarning(false); setEditing(false);
    setSelectedProject(project); setCompactProjectId(null);
    try {
      const fresh = await apiRequest<Project>(`projects/${project.id}`);
      const tokenResult = fresh.is_sample ? { items: [] as Token[] } : await apiRequest<{ items: Token[] }>(`projects/${project.id}/tokens`);
      setSelectedProject(fresh); setTokens(tokenResult.items);
      if (location.hash === '#routing') requestAnimationFrame(() => document.getElementById('routing')?.scrollIntoView({ block: 'start' }));
    } catch (e) { setError(apiErrorMessage(e)); }
  }, [setError, setNotice, setCreatedToken, setEditing, setSelectedProject, setTokens]);

  // Apply ?project= once per navigation, so picking another project afterwards sticks.
  React.useEffect(() => {
    if (!adminPresent || appliedRoute.current === route) return;
    const projectId = new URL(location.origin + route).searchParams.get('project');
    const project = projectId ? projects.find((item) => item.id === projectId) : undefined;
    if (projectId && !project) return; // projects are still loading
    appliedRoute.current = route;
    if (project && selected?.id !== project.id) queueMicrotask(() => void selectProject(project));
  }, [adminPresent, projects, route, selectProject, selected?.id]);

  React.useEffect(() => {
    const url = new URL(location.origin + route);
    const projectId = url.searchParams.get('project');
    if (url.hash === '#routing' && projectId && selected?.id === projectId) {
      requestAnimationFrame(() => {
        const routing = document.getElementById('routing');
        routing?.closest('details')?.setAttribute('open', '');
        routing?.scrollIntoView({ block: 'start' });
      });
    }
  }, [route, selected?.id]);

  React.useEffect(() => {
    let live = true;
    apiRequest<{ admin: Admin; csrf_token: string }>('auth/session').then((session) => {
      if (!live) return;
      setCsrfToken(session.csrf_token); setAdmin(session.admin);
      return refreshProjects(false);
    }).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 401 && live) apiRequest<{ required: boolean }>('auth/setup').then(result => { if (live) { setSetupRequired(result.required); setSetupCheckDone(true); } }).catch(() => {});
      else if (live) setError(apiErrorMessage(e));
    }).finally(() => { if (live) setAuthReady(true); });
    return () => { live = false; };
  }, [refreshProjects]);

  async function run<T>(action: () => Promise<T>, success?: (result: T) => void, failed?: () => void) {
    setBusy(true); setError(''); setNotice('');
    try { const result = await action(); success?.(result); }
    catch (e) {
      setError(apiErrorMessage(e));
      failed?.();
      if (e instanceof ApiError && e.status === 401) { setAdmin(null); setSelectedProject(null); setCsrfToken(null); }
    } finally { setBusy(false); }
  }

  async function login(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await run(async () => apiRequest<{ admin: Admin; csrf_token: string }>('auth/login', {
      method: 'POST', body: JSON.stringify({ email: data.get('email'), password: data.get('password') }),
    }).catch((e: unknown) => { throw e instanceof ApiError && e.status === 401 ? new Error('Wrong email or password.') : e; }), async (session) => { setCsrfToken(session.csrf_token); setAdmin(session.admin); await refreshProjects(false); }, () => emailInput.current?.focus());
  }

  async function logout() {
    await run(() => apiRequest<{ status: string }>('auth/logout', { method: 'POST', body: '{}' }), () => {
      setCsrfToken(null); setAdmin(null); setSelectedProject(null); setProjects([]); setTokens([]); setCreatedToken(null);
    });
  }

  async function saveProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); const data = new FormData(event.currentTarget);
    const mode = data.get('deduplication_mode') ?? selected?.settings.deduplication?.mode ?? 'exact';
    const settings = { ...selected?.settings, corrections: { enabled: data.get('corrections') === 'on' }, deduplication: { mode: String(mode) as 'disabled' | 'exact' | 'semantic' } };
    const payload = { name: String(data.get('name')), slug: String(data.get('slug')), description: String(data.get('description')) || null, settings, ...(selected ? { is_active: data.get('is_active') === 'on' } : {}) };
    const projectSettings = selected && settings.deduplication.mode === 'semantic'
      ? { ...settings, deduplication: { ...selected.settings.deduplication, mode: settings.deduplication.mode } }
      : settings;
    await run(async () => selected
      ? apiRequest<Project>(`projects/${selected.id}`, { method: 'PATCH', body: JSON.stringify({ ...payload, settings: projectSettings }) })
      : apiRequest<Project>('projects', { method: 'POST', body: JSON.stringify(payload) }), async (project) => {
      setSelectedProject(project); setEditing(false); setNotice(selected ? 'Project settings saved.' : 'Project created.'); if (!selected) setCompactProjectId(project.id);
      window.dispatchEvent(new Event('sample-data-refresh'));
      if (createFromBanner) navigate('/');
      await refreshProjects(showArchived);
      const tokenResult = await apiRequest<{ items: Token[] }>(`projects/${project.id}/tokens`); setTokens(tokenResult.items);
    });
  }

  async function changeProjectState(project: Project, action: 'archive' | 'restore') {
    await run(() => apiRequest<Project>(`projects/${project.id}/${action}`, { method: 'POST', body: '{}' }), async (updated) => {
      setSelectedProject(updated); setNotice(action === 'archive' ? 'Project archived.' : 'Project restored.'); await refreshProjects(showArchived);
    });
  }

  async function createToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    const data = new FormData(event.currentTarget);
    const scopes: string[] = [...(data.get('gap-scope') === 'on' ? [TOKEN_SCOPES.gap] : []), ...(data.get('correction-scope') === 'on' ? [TOKEN_SCOPES.correction] : []), ...(data.get('read-scope') === 'on' ? [TOKEN_SCOPES.gapsRead] : [])];
    setError(''); setNotice(''); setTokenFormError('');
    if (!scopes.length) { setTokenFormError('Choose at least one scope.'); return; }
    if (scopes.includes(TOKEN_SCOPES.correction) && !scopes.includes(TOKEN_SCOPES.gap)) { setTokenFormError(`${TOKEN_SCOPES.correction} needs ${TOKEN_SCOPES.gap}.`); return; }
    const form = event.currentTarget;
    await run(() => apiRequest<CreatedToken>(`projects/${selected.id}/tokens`, { method: 'POST', body: JSON.stringify({ name: data.get('token-name'), scopes }) }), async (token) => {
      setCreatedToken(token); setCompactProjectId(selected.id); setNotice('Token created. Copy it now; it cannot be shown again.');
      const result = await apiRequest<{ items: Token[] }>(`projects/${selected.id}/tokens`); setTokens(result.items);
      form.reset(); setShowGapReadWarning(false);
    });
  }

  async function revokeToken(token: Token) {
    if (!selected || !window.confirm(`Revoke “${token.name}”? Applications using it will stop authenticating.`)) return;
    await run(() => apiRequest<Token>(`projects/${selected.id}/tokens/${token.id}/revoke`, { method: 'POST', body: '{}' }), async () => {
      setNotice('Token revoked.'); const result = await apiRequest<{ items: Token[] }>(`projects/${selected.id}/tokens`); setTokens(result.items);
    });
  }

  if (!authReady) return <Shell><main className="center"><p role="status">Checking your session…</p></main></Shell>;
  if (pathname === '/setup') return <Shell><SetupPage token={setupToken} onSuccess={async (createdAdmin, csrf, sampleLoaded, sampleAttempted) => { setCsrfToken(csrf); setAdmin(createdAdmin); await refreshProjects(false).catch((e: unknown) => setError(apiErrorMessage(e))); setTimeout(() => window.dispatchEvent(new CustomEvent('first-run-notice', { detail: sampleAttempted && !sampleLoaded ? "Account created. Sample data couldn't be loaded. You can try again below." : sampleLoaded ? SETUP_SAMPLE_NOTICE : SETUP_PLAIN_NOTICE })), 0); navigate('/inbox'); }} /></Shell>;
  if (!admin) return <Shell><main className="center">{setupRequired ? <section className="welcome-card" aria-labelledby="setup-needed-title"><div className="eyebrow">SETUP NEEDED</div><h1 id="setup-needed-title" tabIndex={-1}>Finish setup from the container logs</h1><p>This server has no administrator yet. Kebivo printed a one-time setup link when it started. Copy it from the logs and open it in this browser.</p><CommandBlock command="docker logs kebivo"/><p>Use the last line that starts with <code>Kebivo setup:</code>; the link follows it. If you mapped a port other than 8000, change 8000 in the link to yours. If the container has a different name, use that name. The link expires after 60 minutes; restarting the container prints a new one.</p><p className="fine-print">Using the command line instead? See the <a className="app-link" href="https://docs.kebivo.com/">server documentation</a>.</p></section> : <section className="welcome-card" aria-labelledby="welcome-title">
    <div className="eyebrow">ADMINISTRATOR ACCESS</div><h1 id="welcome-title" tabIndex={-1}>Sign in to your workspace</h1>
    <p className="intro">{setupCheckDone ? 'Sign in with the administrator account for this server.' : 'Use the administrator account created from the server command line.'}</p>
    <ErrorMessage message={error} />
    <form onSubmit={login}>
      <label htmlFor="email">Email address</label><input ref={emailInput} id="email" name="email" type="email" autoComplete="username" required />
      <label htmlFor="password">Password</label><input id="password" name="password" type="password" autoComplete="current-password" required />
      <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
    <p className="fine-print">{setupCheckDone ? <>No signup. The administrator is created on first run. See the <a className="app-link" href="https://docs.kebivo.com/">server documentation</a>.</> : <>No signup. Administrators are created from the server command line. See the <a className="app-link" href="https://docs.kebivo.com/">server documentation</a>.</>}</p>
  </section>}</main></Shell>;

  if (route.startsWith('/inbox/groups/')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><GroupDetail groupId={location.pathname.split('/')[3] ?? ''} navigate={navigate} /></Shell>;
  if (route.startsWith('/settings/llm')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><main className="dashboard-main"><section className="dashboard"><div className="dashboard-heading"><div><div className="eyebrow">CONFIGURATION</div><h1 tabIndex={-1}>Settings</h1><p className="subtle">Configure optional language model providers.</p></div></div><SettingsNav active="llm" navigate={navigate}/><LlmSettings /></section></main></Shell>;
  if (route.startsWith('/settings')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><GeneralSettings navigate={navigate}/></Shell>;
  if (/^\/inbox\/[^/]+$/.test(location.pathname)) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><LegacyEventLink eventId={location.pathname.split('/')[2]} navigate={navigate} /></Shell>;
  if (route.startsWith('/inbox')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><Inbox path={location.pathname} navigate={navigate} /></Shell>;
  if (route.startsWith('/deliveries')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><Deliveries navigate={navigate} /></Shell>;
  if (route.startsWith('/destinations')) return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><Destinations navigate={navigate} /></Shell>;
  return <Shell navigate={navigate} route={route} accountEmail={admin.email} onSignOut={logout}><main className="dashboard-main">
    <section className="dashboard" aria-labelledby="dashboard-title">
      <div className="dashboard-heading"><div><div className="eyebrow">KEBIVO</div><h1 id="dashboard-title" tabIndex={-1}>Dashboard</h1><p className="subtle">Feedback activity and project settings.</p></div></div>
      <ErrorMessage message={error} /><div role="status" className="notice">{notice}</div>
      {!selected && !editing && !createFromBanner && <FirstRunEmpty dashboard navigate={navigate} projectId={projects.find(project=>!project.archived_at&&!project.is_sample)?.id} />}
      {!selected && !editing && !createFromBanner && <FirstRunChecklist projects={projects.filter(project=>!project.archived_at)} navigate={navigate} onShownChange={setChecklistShown} />}
      {!selected && !editing && !createFromBanner && <DashboardSummary navigate={navigate} />}
      <div className="dashboard-grid">
        <section className="panel project-panel" aria-labelledby="projects-title">
          <div className="panel-heading"><div><h2 id="projects-title">Projects</h2><p className="subtle">{projects.length} {projects.length === 1 ? 'project' : 'projects'}</p></div><button onClick={() => { setSelectedProject(null); setEditing(true); setError(''); setNotice(''); }}>New project</button></div>
          {projects.filter((project) => showArchived || !project.archived_at).length === 0 ? <div className="empty-state"><h3>{showArchived ? 'No projects yet' : 'No active projects'}</h3><p>Create a project to organize feedback and issue credentials.</p><button onClick={() => { setSelectedProject(null); setEditing(true); }}>Create a project</button></div> : <ul className="project-list">{projects.filter((project) => showArchived || !project.archived_at).map((project) => <li key={project.id}>
            <button className={`project-choice ${selected?.id === project.id ? 'selected' : ''}`} onClick={() => void selectProject(project)} aria-current={selected?.id === project.id ? 'true' : undefined}>
              <span className="project-avatar" aria-hidden="true">{project.name.slice(0, 1).toUpperCase()}</span><span className="project-info"><strong>{project.name} {project.is_sample && <SampleBadge />}</strong><small>{project.slug}</small>{!project.is_sample && <small className="last-real-report"><LastRealReport at={project.last_real_report_at} /></small>}</span><span className={`badge ${project.is_active ? 'active' : ''}`}>{project.is_active ? 'Active' : 'Disabled'}</span>
            </button></li>)}</ul>}
          <label className="checkbox-row archived-toggle"><input type="checkbox" checked={showArchived} onChange={(e) => { const includeArchived = e.target.checked; setShowArchived(includeArchived); if (!includeArchived && selected?.is_sample && selected.archived_at) { setSelectedProject(null); setTokens([]); setEditing(false); } void refreshProjects(includeArchived).catch((err: unknown) => setError(apiErrorMessage(err))); }} /> Show archived projects</label>
          {showArchived && <ArchivedProjects projects={projects} onRestore={(p) => void changeProjectState(p, 'restore')} />}
        </section>
        <section className="detail-column" aria-live="polite">
          {editing || createFromBanner ? <ProjectForm key={selected?.id ?? 'new'} project={selected} busy={busy} onCancel={() => { setEditing(false); if (createFromBanner) navigate('/'); }} onSubmit={saveProject} /> : selected ? <>
            <section className="panel detail-panel" aria-labelledby="project-detail-title">
              <div className="panel-heading"><div><div className="eyebrow">PROJECT SETTINGS</div><h2 id="project-detail-title">{selected.name} {selected.is_sample && <SampleBadge />}</h2><p className="subtle">{selected.description || 'No description'}</p></div><div className="button-row"><a className="text-button" href={`/settings?project=${encodeURIComponent(selected.id)}#export`} onClick={event=>{event.preventDefault();navigate(`/settings?project=${encodeURIComponent(selected.id)}#export`)}}>Export feedback</a><button className="quiet-button" onClick={() => setEditing(true)}>Edit</button>{selected.archived_at ? <button className="quiet-button" onClick={() => void changeProjectState(selected, 'restore')}>Restore</button> : <button className="danger-button" onClick={() => window.confirm(`Archive “${selected.name}”? This disables its tokens but keeps settings and history.`) && void changeProjectState(selected, 'archive')}>Archive</button>}</div></div>
              <dl className="settings-summary"><div><dt>Slug</dt><dd>{selected.slug}</dd></div><div><dt>Status</dt><dd>{selected.archived_at ? 'Archived' : selected.is_active ? 'Active' : 'Disabled'}</dd></div>{!selected.is_sample && <div><dt>Reports</dt><dd><LastRealReport at={selected.last_real_report_at} /></dd></div>}<div><dt>Corrections policy</dt><dd>{selected.settings.corrections?.enabled ? 'Enabled' : 'Disabled'}</dd></div><div><dt>Deduplication</dt><dd>{selected.settings.deduplication?.mode ?? (selected.settings.deduplication?.enabled === false ? 'Disabled' : 'Exact')}</dd></div></dl>
            </section>
            {selected.is_sample ? <section className="panel"><p>Sample projects can't have tokens or receive events. Create your own project to connect an app.</p><button onClick={() => { setSelectedProject(null); setEditing(true); }}>Create a project</button></section> : <><section className="panel" aria-labelledby="tokens-title"><div className="panel-heading"><div><div className="eyebrow">CREDENTIALS</div><h2 id="tokens-title">Project tokens</h2></div></div>
              {!selected.archived_at && <form className="token-form" onSubmit={createToken}>
                <div className="form-row"><div><label htmlFor="token-name">Token name</label><input id="token-name" name="token-name" maxLength={120} placeholder="Production integration" required /></div><button disabled={busy}>Create token</button></div>
                <label className="checkbox-row"><input name="gap-scope" type="checkbox" defaultChecked onChange={(event) => setShowGapReadWarning(hasGapReadScopes(event.currentTarget.form))} /> Grant <code>{TOKEN_SCOPES.gap}</code><span className="subtle"> (report gaps; turn off for a read-only token)</span></label>
                <label className="checkbox-row"><input name="correction-scope" type="checkbox" disabled={!selected.settings.corrections?.enabled} /> Grant <code>{TOKEN_SCOPES.correction}</code>{!selected.settings.corrections?.enabled && <span className="subtle"> (enable project correction policy first)</span>}</label>
                <label className="checkbox-row"><input name="read-scope" type="checkbox" onChange={(event) => setShowGapReadWarning(hasGapReadScopes(event.currentTarget.form))} /> Grant <code>{TOKEN_SCOPES.gapsRead}</code><span className="subtle"> (lets this token read the project's gap questions, counts, dates, tags and status; keep it off tokens your assistant uses)</span></label>
                {showGapReadWarning && <p className="inline-note" role="status">This token can report and read gaps. Use separate tokens.</p>}
                {tokenFormError && <p className="error-message" role="alert">{tokenFormError}</p>}
              </form>}
              {tokens.length === 0 ? <div className="empty-inline">No tokens have been issued for this project.</div> : <div className="table-wrap"><table><thead><tr><th scope="col">Name</th><th scope="col">Scopes</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Expires</th><th scope="col">Actions</th></tr></thead><tbody>{tokens.map((token) => <tr key={token.id} className={token.revoked_at ? 'revoked-row' : ''}><th scope="row">{token.name}<small>{token.prefix}… {token.revoked_at ? ' · Revoked' : ''}</small></th><td>{token.scopes.map((scope) => <code className="scope-chip" key={scope}>{scope}</code>)}</td><td>{date(token.created_at)}</td><td>{date(token.last_used_at)}</td><td><TokenExpiry token={token} /></td><td>{!token.revoked_at && <button className="text-button" disabled={busy || Boolean(selected.archived_at)} onClick={() => void revokeToken(token)}>Revoke</button>}</td></tr>)}</tbody></table></div>}
              {createdToken && <div className="secret-reveal" id="new-token-reveal" role="alert"><strong>Copy this token now</strong><p>This secret is shown once. Store it securely; it cannot be retrieved later.</p><label htmlFor="new-token">New token</label><div className="copy-row"><textarea id="new-token" className="token-secret" readOnly rows={3} spellCheck={false} value={createdToken.token} onFocus={(e) => e.currentTarget.select()} /><button type="button" className="quiet-button" onClick={() => void navigator.clipboard?.writeText(createdToken.token).then(() => setNotice('Token copied to clipboard.')).catch(() => setNotice('Select and copy the token manually.'))}>Copy token</button></div><button className="quiet-button dismiss-button" onClick={() => setCreatedToken(null)}>I have saved it</button></div>}
            </section>
              <ConnectPanel key={selected.id} correctionsEnabled={Boolean(selected.settings.corrections?.enabled)} archived={Boolean(selected.archived_at)} isSample={Boolean(selected.is_sample)} projectId={selected.id} /></>}
            <section className="panel project-configuration" aria-label="Project configuration"><details className="configuration-disclosure" open={compactProjectId !== selected.id}><summary>Default tags, deduplication and routing</summary>
              <DefaultTagsEditor key={selected.id} project={selected} busy={busy} onSaved={(updated) => { setSelectedProject(updated); setNotice('Default tags saved.'); }} onError={setError} />
              <SemanticSettings key={`semantic-${selected.id}`} project={selected} onSaved={updated => { const backfill = updated.settings.deduplication?.semantic?.method === 'embeddings' && selected.settings.deduplication?.semantic?.method !== 'embeddings'; setSelectedProject(updated); setNotice(`Deduplication settings saved.${backfill ? ' Existing questions are being sent for indexing.' : ''}`); }} onError={setError} />
              <div id="routing"><Routing project={selected} /></div>
              <p className="scope-note"><strong>Correction access uses two gates.</strong> The project policy above controls whether corrections are accepted. Each token must also include the <code>feedback:correction</code> scope.</p>
            </details>
              {selected.archived_at && <p className="inline-note">Archived {date(selected.archived_at)}. Restore this project before issuing credentials.</p>}
            </section>
          </> : checklistShown === false && <div className="empty-card"><div className="empty-icon" aria-hidden="true">✦</div><h2>Select a project</h2><p>Choose a project to manage its settings and credentials, or create a new one.</p></div>}
        </section>
      </div>
    </section>
  </main></Shell>;
}

function Shell({ children, navigate, route, accountEmail, onSignOut }: { children: React.ReactNode; navigate?: (url: string) => void; route?: string; accountEmail?: string; onSignOut?: () => void }) { const link = (url: string) => (event: React.MouseEvent) => { event.preventDefault(); navigate?.(url); }; const content = <><header className="topbar"><a className="brand" href="/" onClick={link('/')} aria-label={`${projectConfig.display_name} home`}><BrandMark/><span>{projectConfig.display_name}</span></a>{navigate && <nav aria-label="Main navigation" className="top-nav"><a href="/" onClick={link('/')} aria-current={route === '/' ? 'page' : undefined}>Dashboard</a><a href="/inbox" onClick={link('/inbox')} aria-current={route?.startsWith('/inbox') ? 'page' : undefined}>Inbox</a><a href="/destinations" onClick={link('/destinations')} aria-current={route?.startsWith('/destinations') ? 'page' : undefined}>Destinations</a><a href="/deliveries" onClick={link('/deliveries')} aria-current={route?.startsWith('/deliveries') ? 'page' : undefined}>Deliveries</a><a href="/settings" onClick={link('/settings')} aria-current={route?.startsWith('/settings') ? 'page' : undefined}>Settings</a></nav>}{accountEmail&&<AccountMenu email={accountEmail} onSignOut={onSignOut??(()=>{})}/>}</header><FirstRunNotice/>{children}<footer>{projectConfig.display_name} · self-hosted</footer></>; return <div className="app-shell">{accountEmail ? <FirstRunProvider navigate={navigate ?? (()=>{})}>{content}</FirstRunProvider> : content}</div>; }
function AccountMenu({email,onSignOut}:{email:string;onSignOut:()=>void}){const [open,setOpen]=React.useState(false);const root=React.useRef<HTMLDivElement>(null);const trigger=React.useRef<HTMLButtonElement>(null);return <div className="account-menu" ref={root} onBlur={event=>{if(!root.current?.contains(event.relatedTarget as Node|null))setOpen(false)}} onKeyDown={event=>{if(event.key==='Escape'&&open){setOpen(false);trigger.current?.focus()}}}><button ref={trigger} type="button" className="account-trigger" aria-expanded={open} onClick={()=>setOpen(value=>!value)}><span className="account-email">{email}</span><span className="account-mobile-label">Account</span><span aria-hidden="true">▾</span></button>{open&&<div className="account-menu-panel"><button type="button" className="quiet-button" onClick={onSignOut}>Sign out</button></div>}</div>;}
function BrandMark(){return <svg className="brand-mark" aria-hidden="true" viewBox="0 0 64 64"><defs><clipPath id="brand-mark-clip"><rect x="26" y="26" width="34" height="34" rx="6"/></clipPath></defs><circle cx="25" cy="25" r="21" fill="#1f4d3d"/><rect x="26" y="26" width="34" height="34" rx="6" fill="#285f4c"/><circle cx="25" cy="25" r="21" fill="#e3f0ea" clipPath="url(#brand-mark-clip)"/></svg>;}
function ErrorMessage({ message }: { message: string }) { return message ? <p className="error-message" role="alert">{message}</p> : null; }
export function DefaultTagsEditor({ project, busy, onSaved, onError }: { project: Project; busy: boolean; onSaved: (project: Project) => void; onError: (message: string) => void }) {
  const [value, setValue] = React.useState(project.tags.filter(tag=>tag.is_default).map(tag=>tag.name).join('\n'));
  const [saving, setSaving] = React.useState(false);
  const defaults = project.tags.filter(tag=>tag.is_default);
  async function submit(event: React.FormEvent) { event.preventDefault(); onError(''); setSaving(true); try { const result = await apiRequest<Project>(`projects/${project.id}/default-tags`, { method:'PUT', body:JSON.stringify({tags:value.split(/[\n,]/).map(v=>v.trim()).filter(Boolean)}) }); onSaved(result); setValue(result.tags.filter(tag=>tag.is_default).map(tag=>tag.name).join('\n')); } catch(e) { onError(apiErrorMessage(e)); } finally { setSaving(false); } }
  return <section className="default-tags" aria-labelledby="default-tags-title"><h3 id="default-tags-title">Default tags</h3><p className="subtle">One tag per line. Submitted tags stay visible on existing feedback.</p><form onSubmit={submit}><label htmlFor="default-tags">Default tags</label><textarea id="default-tags" rows={4} value={value} onChange={e=>setValue(e.target.value)} disabled={busy||saving||Boolean(project.archived_at)} /><button disabled={busy||saving||Boolean(project.archived_at)}>{saving?'Saving…':'Save default tags'}</button></form><div className="normalized-tags"><strong>Normalized slugs</strong>{defaults.length ? <ul>{defaults.map(tag=><li key={tag.slug}><span>{tag.name}</span><code>{tag.slug}</code></li>)}</ul> : <p className="subtle">No default tags.</p>}</div></section>;
}
export function SemanticSettings({ project, onSaved, onError }: { project: Project; onSaved: (project: Project) => void; onError: (message: string) => void }) {
  type Provider = { id: string; name: string; provider_type: 'openai_compatible' | 'azure_openai' | 'local'; base_url: string; model: string | null; enabled: boolean };
  type Defaults = { embeddings: { similarity_threshold: number; max_scan: number; max_scan_cap: number } };
  type Similarity = { group_id: string; representative_event_id: string; similarity: number; question_excerpt?: string; threshold_met: boolean };
  type Preview = { method?: string; exact_match_group_id?: string | null; similarities?: Similarity[]; verdict?: { outcome?: string; error_category?: string }; similarity_threshold?: number };
  const d = project.settings.deduplication ?? {}, sem = d.semantic ?? {};
  const [providers, setProviders] = React.useState<Provider[]>([]), [defaults, setDefaults] = React.useState<Defaults | null>(null);
  const [preview, setPreview] = React.useState<Preview | null>(null), [previewError, setPreviewError] = React.useState(''), [previewBusy, setPreviewBusy] = React.useState(false);
  const [saving, setSaving] = React.useState(false), [loading, setLoading] = React.useState(true);
  const [mode, setMode] = React.useState<'disabled' | 'exact' | 'semantic'>(d.mode ?? (d.enabled === false ? 'disabled' : 'exact'));
  const [method, setMethod] = React.useState<'judge' | 'embeddings'>(sem.method ?? 'judge');
  const [providerId, setProviderId] = React.useState(sem.provider_id ?? '');
  const [judge, setJudge] = React.useState({ model: sem.model ?? '', candidate_count: sem.candidate_count ?? 5, min_confidence: sem.min_confidence ?? 0.85, timeout_seconds: sem.timeout_seconds ?? 15, max_attempts: sem.max_attempts ?? 2 });
  const [embedding, setEmbedding] = React.useState({ model: sem.embedding_model ?? '', threshold: sem.similarity_threshold, max_scan: sem.max_scan });
  const [ack, setAck] = React.useState(false), [errors, setErrors] = React.useState<Record<string, string>>({}), [formError, setFormError] = React.useState('');
  const provider = providers.find(item => item.id === providerId);
  const compatible = providers.filter(item => item.provider_type === 'openai_compatible' || item.provider_type === 'local');
  const initialMethod = sem.method ?? 'judge', initialProviderId = sem.provider_id ?? '';
  const helpIds = (key: string) => `${key}-help${errors[key] ? ` ${key}-error` : ''}`;
  React.useEffect(() => {
    let live = true;
    Promise.all([apiRequest<{items:Provider[]}>('admin/llm-providers'), apiRequest<Defaults>(`projects/dedup/defaults`)]).then(([p, defs]) => {
      if (!live) return;
      const enabled = p.items.filter(item => item.enabled); setProviders(enabled); setDefaults(defs);
      if (!initialProviderId || !enabled.some(item => item.id === initialProviderId && (initialMethod !== 'embeddings' || item.provider_type !== 'azure_openai'))) {
        const next = initialMethod === 'embeddings' ? enabled.find(item => item.provider_type !== 'azure_openai') : enabled[0];
        if (next) setProviderId(next.id);
      }
      setEmbedding(value => ({ ...value, threshold: value.threshold ?? defs.embeddings.similarity_threshold, max_scan: value.max_scan ?? defs.embeddings.max_scan }));
    }).catch(e => { if (live) onError(apiErrorMessage(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [initialMethod, initialProviderId, onError]);
  function changeMethod(value: 'judge' | 'embeddings') {
    setMethod(value); setAck(false); setErrors({}); setFormError('');
    if (value === 'embeddings' && provider?.provider_type === 'azure_openai') setProviderId(compatible[0]?.id ?? '');
  }
  function changeProvider(value: string) {
    const next = providers.find(item => item.id === value);
    if (provider && next && ((provider.provider_type === 'local') !== (next.provider_type === 'local'))) setAck(false);
    setProviderId(value);
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); const nextErrors: Record<string,string> = {};
    if (mode === 'semantic') {
      if (!ack) nextErrors.ack = 'Confirm the privacy statement before saving.';
      if (method === 'embeddings') {
        if (!compatible.length) nextErrors.provider = 'Embeddings need an OpenAI-compatible or local provider. Add one under LLM providers.';
        if (!embedding.model.trim()) nextErrors.embedding_model = 'Enter an embedding model.';
        if (embedding.threshold == null || embedding.threshold < 0.5 || embedding.threshold > 0.99) nextErrors.threshold = 'Enter a threshold from 0.50 to 0.99.';
        if (embedding.max_scan == null || embedding.max_scan < 1 || embedding.max_scan > (defaults?.embeddings.max_scan_cap ?? 5000)) nextErrors.max_scan = 'Enter a value from 1 to 5,000.';
      }
    }
    setErrors(nextErrors); setFormError(Object.values(nextErrors)[0] ?? '');
    if (Object.keys(nextErrors).length) { const ids: Record<string,string> = { provider:'semantic-provider', embedding_model:'embedding-model', threshold:'similarity-threshold', max_scan:'max-scan', ack:'privacy-ack' }; document.getElementById(ids[Object.keys(nextErrors)[0]])?.focus(); return; }
    const semantic = method === 'embeddings'
      ? { method, provider_id: providerId, embedding_model: embedding.model.trim(), similarity_threshold: embedding.threshold ?? defaults?.embeddings.similarity_threshold, max_scan: embedding.max_scan ?? defaults?.embeddings.max_scan }
      : { method, provider_id: providerId, model: judge.model || null, candidate_count: judge.candidate_count, min_confidence: judge.min_confidence, timeout_seconds: judge.timeout_seconds, max_attempts: judge.max_attempts };
    const deduplication = mode === 'semantic' ? { mode, privacy_acknowledged: true, semantic } : { mode };
    setSaving(true); try { const updated = await apiRequest<Project>(`projects/${project.id}`, { method:'PATCH', body: JSON.stringify({ settings: { ...project.settings, deduplication } }) }); onSaved(updated); }
    catch(e) { if (e instanceof ApiError && e.fields.length) { const mapped = Object.fromEntries(e.fields.map(field => [field.field.split('.').at(-1) ?? field.field, field.message])); setErrors(mapped); setFormError(e.message); const ids: Record<string,string> = { provider:'semantic-provider', provider_id:'semantic-provider', embedding_model:'embedding-model', similarity_threshold:'similarity-threshold', max_scan:'max-scan' }; document.getElementById(ids[Object.keys(mapped)[0]] ?? Object.keys(mapped)[0])?.focus(); } else onError(apiErrorMessage(e)); }
    finally { setSaving(false); }
  }
  async function runPreview(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = new FormData(e.currentTarget); setPreview(null); setPreviewError(''); setPreviewBusy(true);
    try { setPreview(await apiRequest<Preview>(`admin/projects/${project.id}/dedup/preview`, { method:'POST', body: JSON.stringify({event_type: form.get('event_type'), question: form.get('question')}) })); }
    catch(e) { setPreviewError(e instanceof ApiError ? e.code || String(e.status) : 'unknown'); } finally { setPreviewBusy(false); }
  }
  const hosted = provider?.provider_type === 'openai_compatible';
  let endpointHost = provider?.base_url ?? '{endpoint_host}';
  try { if (provider?.base_url) endpointHost = new URL(provider.base_url).host; } catch { /* Keep the configured endpoint visible if it is not a valid URL. */ }
  const privacy = method === 'judge'
    ? "I understand that new question text and up to 10 similar question excerpts will be sent to the selected provider. No names, metadata or group IDs are sent. The provider's retention and processing policies apply."
    : hosted
      ? `I understand that when I save, Kebivo sends up to ${embedding.max_scan ?? defaults?.embeddings.max_scan ?? ''} existing questions to this endpoint once to index them, and sends each new question as it arrives. Only question text is sent, truncated to 2,000 characters. Answers, corrections, context, tags, metadata, user references and IDs are never sent. The provider's retention and processing policies apply.`
      : `I understand that when I save, Kebivo sends up to ${embedding.max_scan ?? defaults?.embeddings.max_scan ?? ''} existing questions to the local embedding endpoint once to index them, and sends each new question as it arrives. Only question text is sent, truncated to 2,000 characters; no answers, corrections, context, tags, metadata, user references or IDs. Question text goes only to ${endpointHost}; if that endpoint runs on this host or its private network, it does not leave your infrastructure.`;
  return <section className="panel" aria-labelledby="semantic-title"><h2 id="semantic-title">Deduplication and semantic matching</h2>
    <form className="project-form" noValidate onSubmit={e => void submit(e)}>
      <fieldset disabled={saving}><label htmlFor="dedup-mode">Mode</label><select id="dedup-mode" value={mode} onChange={e => { setMode(e.target.value as typeof mode); setAck(false); setErrors({}); setFormError(''); }}><option value="disabled">Disabled</option><option value="exact">Exact</option><option value="semantic" disabled={!providers.length}>Semantic{!providers.length ? ' (add an LLM provider first)' : ''}</option></select>
      {mode === 'exact' && <p className="help-text" id="dedup-mode-help">{exactHelp}</p>}
      {mode === 'semantic' && <>
        <label htmlFor="semantic-method">Matching method</label><select id="semantic-method" value={method} aria-describedby="semantic-method-help" onChange={e => changeMethod(e.target.value as typeof method)}><option value="judge">Ask an LLM to judge</option><option value="embeddings">Compare embeddings</option></select>
        <p className="help-text" id="semantic-method-help">{method === 'judge' ? 'Sends each new question and similar existing ones to an LLM, which decides if they match. Slower; handles subtle cases.' : 'Turns questions into vectors and groups only very close matches. Fast and cheap, and works with a local model such as nomic-embed-text, but by default it misses most paraphrases. To group more paraphrases, use Ask an LLM to judge.'}</p>
        <label htmlFor="semantic-provider">Provider</label><select id="semantic-provider" value={providerId} onChange={e => changeProvider(e.target.value)} disabled={loading || (method === 'embeddings' && !compatible.length)} aria-describedby={method === 'embeddings' && !compatible.length ? 'provider-error' : undefined} aria-invalid={Boolean(errors.provider)}>
          {method === 'embeddings' && !compatible.length ? <option value="">No compatible provider</option> : !providers.length && <option value="">No provider configured</option>}
          {(method === 'embeddings' ? providers : providers).map(p => <option key={p.id} value={p.id} disabled={method === 'embeddings' && p.provider_type === 'azure_openai'}>{p.name}{method === 'embeddings' && p.provider_type === 'azure_openai' ? ' (Azure not supported)' : ''}</option>)}
        </select>
        {method === 'embeddings' && !compatible.length && <p className="field-error" id="provider-error">{providers.some(item => item.provider_type === 'azure_openai') ? "Azure OpenAI can't be used for embeddings yet. Choose an OpenAI-compatible or local provider." : errors.provider ?? 'Embeddings need an OpenAI-compatible or local provider. Add one under LLM providers.'}</p>}
        {method === 'judge' ? <>
          <label htmlFor="semantic-model">Model override (optional)</label><input id="semantic-model" value={judge.model} onChange={e => setJudge({...judge, model:e.target.value})}/>
          <label htmlFor="candidate-count">Candidate groups (1–10)</label><input id="candidate-count" type="number" min="1" max="10" value={judge.candidate_count} onChange={e => setJudge({...judge, candidate_count:Number(e.target.value)})}/>
          <label htmlFor="min-confidence">Minimum confidence</label><input id="min-confidence" type="number" min="0.5" max="1" step="0.01" value={judge.min_confidence} onChange={e => setJudge({...judge, min_confidence:Number(e.target.value)})}/>
          <label htmlFor="semantic-timeout">Timeout (seconds)</label><input id="semantic-timeout" type="number" min="1" max="30" value={judge.timeout_seconds} onChange={e => setJudge({...judge, timeout_seconds:Number(e.target.value)})}/>
          <label htmlFor="max-attempts">Maximum attempts</label><input id="max-attempts" type="number" min="1" max="3" value={judge.max_attempts} onChange={e => setJudge({...judge, max_attempts:Number(e.target.value)})}/>
        </> : <>
          <label htmlFor="embedding-model">Embedding model</label><input id="embedding-model" value={embedding.model} required onChange={e => setEmbedding({...embedding,model:e.target.value})} aria-describedby={`${helpIds('embedding_model')} embedding-model-help`} aria-invalid={Boolean(errors.embedding_model)}/><p className="help-text" id="embedding-model-help">Model name on the provider, for example nomic-embed-text.</p>{errors.embedding_model && <p className="field-error" id="embedding_model-error">{errors.embedding_model}</p>}
          <label htmlFor="similarity-threshold">Similarity threshold (0.50–0.99)</label><input id="similarity-threshold" type="number" min="0.5" max="0.99" step="0.01" value={embedding.threshold ?? ''} placeholder={defaults?.embeddings.similarity_threshold.toString()} onChange={e => setEmbedding({...embedding,threshold:e.target.value === '' ? undefined : Number(e.target.value)})} aria-describedby={`${helpIds('threshold')} threshold-help`} aria-invalid={Boolean(errors.threshold)}/><p className="help-text" id="threshold-help">Questions at or above this score are grouped. The default is tuned for nomic-embed-text to avoid merging different questions; in our tests it grouped only about 3 in 100 paraphrases. Lowering it groups more paraphrases but merges more different questions: at 0.80 it grouped about 23 in 100 paraphrases, and about 6 in 10 of its groupings were wrong. Other models need their own tuning. Check with the preview, or run dedup-eval on your project's history.</p>{errors.threshold && <p className="field-error" id="threshold-error">{errors.threshold}</p>}
          <details><summary>Advanced</summary><label htmlFor="max-scan">Maximum questions to scan (1–5,000)</label><input id="max-scan" type="number" min="1" max="5000" step="1" value={embedding.max_scan ?? ''} placeholder={defaults?.embeddings.max_scan.toString()} onChange={e => setEmbedding({...embedding,max_scan:e.target.value === '' ? undefined : Number(e.target.value)})} aria-describedby={`${helpIds('max_scan')} max-scan-help`} aria-invalid={Boolean(errors.max_scan)}/><p className="help-text" id="max-scan-help">How many of the most recent groups each new question is compared against, and how many existing questions are sent for indexing when you enable this. Default 2,000, maximum 5,000. Higher values cost more and take longer.</p>{errors.max_scan && <p className="field-error" id="max_scan-error">{errors.max_scan}</p>}</details>
        </>}
        <label className="checkbox-row" htmlFor="privacy-ack"><input id="privacy-ack" type="checkbox" checked={ack} onChange={e => setAck(e.target.checked)} aria-describedby={errors.ack ? 'ack-error' : undefined} aria-invalid={Boolean(errors.ack)}/> {privacy}</label>{errors.ack && <p className="field-error" id="ack-error">{errors.ack}</p>}
      </>}
      {formError && <p className="error-message" role="alert">{formError}</p>}
      <button disabled={saving || loading || (mode === 'semantic' && method === 'embeddings' && !compatible.length)}>{saving ? 'Saving…' : 'Save deduplication settings'}</button></fieldset>
    </form>
    <hr/><h3>Preview a submission</h3><form className="project-form" onSubmit={e => void runPreview(e)}><label htmlFor="preview-type">Event type</label><select id="preview-type" name="event_type"><option value="knowledge_gap">Knowledge gap</option><option value="knowledge_correction">Knowledge correction</option></select><label htmlFor="preview-question">Question</label><textarea id="preview-question" name="question" required maxLength={10000}/><button disabled={previewBusy}>{previewBusy ? 'Running preview…' : 'Run preview'}</button></form>
    {previewError && <p role="alert" className="error-message">Preview failed ({previewError}). Check the provider and model.</p>}
    {preview?.method === 'embeddings' && (preview.verdict?.outcome === 'provider_error' || preview.verdict?.outcome === 'provider_unavailable' || preview.verdict?.outcome === 'timeout') ? <p role="alert" className="error-message">Preview failed ({preview.verdict.error_category ?? preview.verdict.outcome}). Check the provider and model.</p> : null}
    {preview?.method === 'embeddings' && !['provider_error', 'provider_unavailable', 'timeout'].includes(preview.verdict?.outcome ?? '') && <div role="status" className="preview-result"><p><strong>{preview.verdict?.outcome === 'matched' || preview.exact_match_group_id ? 'Would group with an existing question.' : 'Would start a new group.'}</strong> Threshold {preview.similarity_threshold?.toFixed(2)}.</p>{preview.similarities?.length ? <div className="table-wrap"><table><caption>Closest existing questions</caption><thead><tr><th scope="col">Similarity</th><th scope="col">Question</th><th scope="col">Result</th></tr></thead><tbody>{preview.similarities.slice(0,5).map(item=><tr key={item.group_id}><td>{item.similarity.toFixed(2)}</td><td title={item.question_excerpt}>{item.question_excerpt ?? 'Existing question'}</td><td>{item.threshold_met ? 'Meets threshold' : 'Below threshold'}</td></tr>)}</tbody></table></div> : preview.exact_match_group_id ? <p>An identical question already exists.</p> : <p>No indexed questions to compare against yet.</p>}</div>}
    {preview && preview.method !== 'embeddings' && <pre className="safe-pre" role="status">{JSON.stringify(preview,null,2)}</pre>}
  </section>;
}
export function McpConnectPanel({ correctionsEnabled }: { correctionsEnabled: boolean }) {
  const endpoint = `${window.location.origin}/mcp`;
  const config = JSON.stringify({ mcpServers: { kebivo: { type: 'http', url: endpoint, headers: { Authorization: 'Bearer <PROJECT_TOKEN>' } } } }, null, 2);
  const claude = `claude mcp add --transport http kebivo ${endpoint} --header "Authorization: Bearer <PROJECT_TOKEN>"`;
  const [notice, setNotice] = React.useState('');
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setNotice(`${label} copied to clipboard.`); }
    catch { setNotice(`Could not copy ${label.toLowerCase()}. Select the text and copy it manually.`); }
  }
  return <section className="mcp-panel" aria-labelledby="mcp-connect-title"><h3 id="mcp-connect-title">Connect over MCP</h3><p className="subtle">Endpoint: <code>{endpoint}</code></p><p>The <code>report_knowledge_gap</code> tool is available to tokens with <code>feedback:gap</code>. The <code>submit_knowledge_correction</code> tool requires <code>feedback:correction</code> and the project corrections policy to be enabled (currently {correctionsEnabled ? <strong>enabled</strong> : <strong>disabled</strong>}). The read-only <code>list_open_gaps</code> tool requires <code>gaps:read</code>.</p><h4 id="mcp-config-heading">Header configuration</h4><pre aria-labelledby="mcp-config-heading" className="safe-pre">{config}</pre><button type="button" className="quiet-button" onClick={() => void copy(config, 'Configuration')}>Copy configuration</button><h4 id="mcp-claude-heading">Claude Code</h4><pre aria-labelledby="mcp-claude-heading" className="safe-pre">{claude}</pre><button type="button" className="quiet-button" onClick={() => void copy(claude, 'Claude Code command')}>Copy Claude Code command</button>{notice && <p role="status" className="subtle">{notice}</p>}<p className="subtle">Clients see policy or scope changes on their next tool refresh.</p></section>;
}
function ArchivedProjects({ projects, onRestore }: { projects: Project[]; onRestore: (project: Project) => void }) {
  const archived = projects.filter((p) => p.archived_at);
  return <div className="archived-list"><h3>Archived</h3>{archived.length === 0 ? <p className="subtle">No archived projects.</p> : archived.map((project) => <div className="archived-item" key={project.id}><span>{project.name}</span><button className="text-button" onClick={() => onRestore(project)}>Restore</button></div>)}</div>;
}
const slugLetters: Record<string, string> = { ß: 'ss', ł: 'l', ø: 'o', đ: 'd', ð: 'd', þ: 'th', æ: 'ae', œ: 'oe', ı: 'i' };
function slugFromName(name: string) {
  return name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[ßłøđðþæœı]/g, c => slugLetters[c]).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100).replace(/-+$/, '');
}
function ProjectForm({ project, busy, onCancel, onSubmit }: { project: Project | null; busy: boolean; onCancel: () => void; onSubmit: (event: React.FormEvent<HTMLFormElement>) => void }) {
  const firstRun = useFirstRun();
  const [slug, setSlug] = React.useState(project?.slug ?? '');
  const [slugEdited, setSlugEdited] = React.useState(Boolean(project));
  const [hasName, setHasName] = React.useState(false);
  const [moreOpen, setMoreOpen] = React.useState(false);
  const moreRef = React.useRef<HTMLDetailsElement>(null);
  const slugMissing = !slugEdited && !slug && hasName;
  const slugField = <><label htmlFor="project-slug">Slug</label><input id="project-slug" name="slug" value={slug} onChange={event => { setSlugEdited(true); setSlug(event.target.value); }} pattern="[a-zA-Z0-9](?:[a-zA-Z0-9\-]{0,98}[a-zA-Z0-9])?" aria-describedby="slug-help" required /><small id="slug-help" className="subtle">Lowercase letters, numbers, and internal hyphens.{!slugEdited && slug && <> From the name: <code>{slug}</code></>}{slugMissing && <> Can't make one from this name. Type a slug.</>}</small></>;
  const details = <><label htmlFor="project-description">Description <span className="subtle">(optional)</span></label><textarea id="project-description" name="description" defaultValue={project?.description ?? ''} maxLength={5000} rows={3} />
      <fieldset><legend>Project policies</legend><label className="checkbox-row"><input type="checkbox" name="corrections" defaultChecked={project?.settings.corrections?.enabled ?? false} /> Enable correction feedback</label><p className="help-text">Tokens also need the correction scope before an integration can submit corrections.</p><label htmlFor="deduplication-mode">Deduplication mode</label><select id="deduplication-mode" name="deduplication_mode" defaultValue={project?.settings.deduplication?.mode ?? (project?.settings.deduplication?.enabled === false ? 'disabled' : 'exact')}><option value="disabled">Disabled</option><option value="exact">Exact</option><option value="semantic" disabled>Semantic (Configure an LLM provider first)</option></select><p className="help-text">{exactHelp}</p><p className="help-text">Add an LLM provider under LLM providers first to enable Semantic.</p></fieldset></>;
  return <section className="panel" aria-labelledby="project-form-title"><div className="panel-heading"><div><div className="eyebrow">{project ? 'EDIT PROJECT' : 'NEW PROJECT'}</div><h2 id="project-form-title">{project ? 'Project settings' : 'Create a project'}</h2></div></div>
    {firstRun?.sample?.present && !firstRun.sample.has_real_projects && !project && <p className="scope-note">Create a project for your app. It gets its own token; the sample projects can't have one.</p>}
    <form className="project-form" onSubmit={onSubmit} onInvalidCapture={() => { if (moreRef.current) moreRef.current.open = true; }}><label htmlFor="project-name">Name</label><input id="project-name" name="name" autoFocus={!project} defaultValue={project?.name ?? ''} maxLength={200} required aria-describedby={project ? undefined : 'name-help'} onChange={event => { setHasName(Boolean(event.target.value.trim())); if (!slugEdited) { const next = slugFromName(event.target.value); setSlug(next); if (!next && event.target.value.trim()) setMoreOpen(true); } }} />
      {project ? <>{slugField}{details}<label className="checkbox-row"><input type="checkbox" name="is_active" defaultChecked={project.is_active} /> Project is active</label></> : <>
        <small id="name-help" className="subtle">{slug && !moreOpen ? <>Slug: <code>{slug}</code>. You can change it and the defaults under More options.</> : 'You can change the slug and the defaults under More options.'}</small>
        <details ref={moreRef} className="more-options" open={moreOpen} onToggle={event => setMoreOpen(event.currentTarget.open)}><summary>More options</summary>{slugField}{details}</details>
      </>}
      <div className="button-row"><button disabled={busy}>{busy ? 'Saving…' : project ? 'Save changes' : 'Create project'}</button><button type="button" className="quiet-button" onClick={onCancel}>Cancel</button></div>
    </form></section>;
}

const rootElement = document.getElementById('root');
if (rootElement) createRoot(rootElement).render(<React.StrictMode><App /></React.StrictMode>);
