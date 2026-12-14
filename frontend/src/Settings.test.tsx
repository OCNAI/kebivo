import { afterEach,describe,expect,it,vi } from 'vitest';
import { act } from 'react';
import { createRoot,type Root } from 'react-dom/client';
import { ConnectPanel } from './ConnectPanel';
import { GeneralSettings } from './Settings';

Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
describe('P7 settings and integration',()=>{
  let host:HTMLDivElement; let root:Root; const originalFetch=globalThis.fetch;
  afterEach(()=>{act(()=>root.unmount());host.remove();globalThis.fetch=originalFetch;vi.restoreAllMocks();vi.useRealTimers();});
  it('shows read-only retention settings, disabled classes, runs, operations and an export link',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    globalThis.fetch=vi.fn(async input=>{const path=String(input);if(path.endsWith('/admin/settings'))return new Response(JSON.stringify({version:'0.1.0',retention:{feedback_days:0,delivery_log_days:30,audit_days:90,next_run_at:'2026-10-22T02:10:00Z',last_runs:[{started_at:'2026-10-21T02:10:00Z',finished_at:'2026-10-21T02:11:00Z',status:'failed',counts:{feedback:0,delivery_attempts:4,audit_events:2},error_category:'database_busy'}]},operations:{mcp_enabled:true,feedback_rate_limit_per_token:120,feedback_rate_limit_per_ip:300,body_limit_bytes:65536,private_webhook_default:false,trusted_proxies_count:0,seen_address:'203.0.113.9'}}));return new Response(JSON.stringify({items:[{id:'p1',name:'Support',slug:'support',archived_at:null}]}));}) as typeof fetch;
    await act(async()=>{root.render(<GeneralSettings navigate={()=>{}}/>);await new Promise(r=>setTimeout(r,25));});
    expect(host.textContent).toContain('Automatic deletion is off');expect(host.textContent).toContain('4 removed');expect(host.textContent).toContain('Cause: database_busy');
    expect(host.querySelector('a[download]')?.getAttribute('href')).toBe('/api/v1/admin/projects/p1/export');expect(host.querySelectorAll('input,button[type="submit"]')).toHaveLength(0);expect(host.querySelector('.proxy-warning')).toBeNull();expect(host.textContent).toContain('Your address as Kebivo sees it');expect(host.textContent).toContain('203.0.113.9');
  });
  it('shows the proxy warning from the server',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const warning="Login limits and rate limits see one address for every client. List every proxy hop in TRUSTED_PROXY_IPS; appending proxies are supported.";
    globalThis.fetch=vi.fn(async input=>String(input).endsWith('/admin/settings')?new Response(JSON.stringify({version:'0.6.0',retention:{feedback_days:180,delivery_log_days:30,audit_days:90,next_run_at:null,last_runs:[]},operations:{mcp_enabled:true,feedback_rate_limit_per_token:120,feedback_rate_limit_per_ip:300,body_limit_bytes:131072,private_webhook_default:false,trusted_proxies_count:0,proxy_warning:warning}})):new Response(JSON.stringify({items:[]}))) as typeof fetch;
    await act(async()=>{root.render(<GeneralSettings navigate={()=>{}}/>);await new Promise(r=>setTimeout(r,25));});
    expect(host.querySelector('.proxy-warning[role="status"]')?.textContent).toContain(warning);
  });
  it('keeps user-entered project values out of snippets and never inserts a real token',()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);Object.defineProperty(window,'location',{configurable:true,value:{origin:'https://kebivo.example.org'}});
    act(()=>root.render(<ConnectPanel correctionsEnabled={false}/>));
    expect(host.textContent).not.toContain('Bad\n"name');expect(host.textContent).toContain('Bearer $KEBIVO_TOKEN');expect(host.textContent).toContain('<PROJECT_TOKEN>');expect(host.textContent).not.toContain('kebivo_pt_');
  });
  it('offers a thumbs-down example even when corrections are off',()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    act(()=>root.render(<ConnectPanel correctionsEnabled={false}/>));
    const option=[...host.querySelectorAll<HTMLButtonElement>('.event-type-toggle button')].find(button=>button.textContent==='Wrong answer (thumbs-down)')!;
    expect(option.disabled).toBe(false);expect(host.textContent).not.toContain('thumbs-down"');
    act(()=>option.click());
    expect(option.getAttribute('aria-pressed')).toBe('true');expect(host.querySelector('.snippet-code')?.textContent).toContain('"thumbs-down"');expect(host.querySelector('.snippet-code')?.textContent).toContain('previous_answer');
  });
  it('uses a safe local origin when the browser origin contains whitespace or quotes',()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);Object.defineProperty(window,'location',{configurable:true,value:{origin:"https://bad' origin"}});
    act(()=>root.render(<ConnectPanel correctionsEnabled/>));expect(host.textContent).toContain('http://127.0.0.1:8000/api/v1/feedback');
  });
  it('sends a test event and links to its group',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const fetch=vi.fn(async()=>new Response(JSON.stringify({event_id:'e1',group_id:'g1'}),{status:202}));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>root.render(<ConnectPanel correctionsEnabled projectId="p1"/>));
    expect(host.textContent).toContain('Sent like a real report. Matching routing rules deliver it to their destinations.');
    await act(async()=>{host.querySelector<HTMLButtonElement>('button')!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    expect(fetch).toHaveBeenCalledWith('/api/v1/projects/p1/test-event',expect.objectContaining({method:'POST'}));
    expect(host.textContent).toContain('Test event sent.');
    expect(host.querySelector<HTMLAnchorElement>('a[href^="/inbox/groups/g1"]')?.textContent).toBe('View group');
  });
  it('shows the first-report status changing from waiting to received',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let count=0;
    globalThis.fetch=vi.fn(async input=>String(input).endsWith('/first-report')?new Response(JSON.stringify(count++===0?{count:0,latest:null}:{count:1,latest:{received_at:new Date().toISOString(),token_name:'support-token',group_id:'g-real'}})):new Response('{}')) as typeof fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);await new Promise(resolve=>setTimeout(resolve,0));});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Waiting for your first report');
    await act(async()=>{host.querySelector<HTMLButtonElement>('.first-report button')!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Received 1 report, latest from token support-token');
    expect(host.querySelector('a[href="/inbox/groups/g-real"]')).not.toBeNull();
  });
  it('rechecks while waiting and stops when the first report arrives',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let calls=0;const fetch=vi.fn(async()=>new Response(JSON.stringify(calls++===0?{count:0,latest:null}:{count:1,latest:null})));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});
    expect(host.querySelector('.first-report [role="status"]')?.textContent).toContain('Waiting for your first report.');expect(fetch).toHaveBeenCalledTimes(1);
    await act(async()=>{await vi.advanceTimersByTimeAsync(5_000)});expect(host.querySelector('.first-report [role="status"]')?.textContent).toContain('Received 1 report');
    await act(async()=>{await vi.advanceTimersByTimeAsync(15_000)});expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('stops polling when unmounted',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const fetch=vi.fn(async()=>new Response(JSON.stringify({count:0,latest:null})));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});expect(fetch).toHaveBeenCalledTimes(1);
    act(()=>root.unmount());await act(async()=>{await vi.advanceTimersByTimeAsync(10_000)});expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('makes no requests while hidden and restarts the two-minute window when visible',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let visibility='visible';vi.spyOn(document,'visibilityState','get').mockImplementation(()=>visibility as DocumentVisibilityState);
    const setVisibility=async(value:string)=>{visibility=value;await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));for(let i=0;i<6;i++)await Promise.resolve()})};
    const status=()=>host.querySelector('.first-report [role="status"]')?.textContent;
    const fetch=vi.fn(async()=>new Response(JSON.stringify({count:0,latest:null})));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});
    await setVisibility('hidden');await act(async()=>{window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(300_000)});expect(fetch).toHaveBeenCalledTimes(1);
    await setVisibility('visible');expect(fetch).toHaveBeenCalledTimes(2);expect(status()).toBe('Waiting for your first report.');
    await act(async()=>{await vi.advanceTimersByTimeAsync(119_000)});expect(fetch).toHaveBeenCalledTimes(25);expect(status()).toBe('Waiting for your first report.');
    await act(async()=>{await vi.advanceTimersByTimeAsync(20_000)});expect(fetch).toHaveBeenCalledTimes(25);expect(status()).toContain('Kebivo stopped checking.');
  });
  it('makes no request when opened in a hidden tab until it is visible',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let visibility='hidden';vi.spyOn(document,'visibilityState','get').mockImplementation(()=>visibility as DocumentVisibilityState);
    const fetch=vi.fn(async()=>new Response(JSON.stringify({count:0,latest:null})));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);await vi.advanceTimersByTimeAsync(20_000)});expect(fetch).not.toHaveBeenCalled();
    visibility='visible';await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await vi.advanceTimersByTimeAsync(0)});expect(fetch).toHaveBeenCalledTimes(1);
    await act(async()=>{await vi.advanceTimersByTimeAsync(5_000)});expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('stops polling after a recheck fails',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let calls=0;const fetch=vi.fn(async()=>calls++===0?new Response(JSON.stringify({count:0,latest:null})):new Response('{}',{status:503}));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});
    await act(async()=>{await vi.advanceTimersByTimeAsync(5_000)});expect(host.querySelector('.first-report [role="status"]')?.textContent).toContain("Couldn't check for reports. Make sure Kebivo is still running, then press Check again.");
    await act(async()=>{await vi.advanceTimersByTimeAsync(10_000)});expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('times out a hung check, shows it is pending, and lets Check again retry',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    let calls=0;const fetch=vi.fn((_input:RequestInfo|URL,init?:RequestInit)=>calls++===0?Promise.resolve(new Response(JSON.stringify({count:0,latest:null}))):new Promise<Response>((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')))));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});
    await act(async()=>{await vi.advanceTimersByTimeAsync(5_000)});expect(fetch).toHaveBeenCalledTimes(2);
    const button=()=>host.querySelector<HTMLButtonElement>('.first-report button')!;
    await act(async()=>{button().click()});expect(button().textContent).toBe('Checking…');expect(button().getAttribute('aria-busy')).toBe('true');expect(fetch).toHaveBeenCalledTimes(2);
    await act(async()=>{await vi.advanceTimersByTimeAsync(10_000)});
    expect(host.querySelector('.first-report [role="status"]')?.textContent).toContain("Couldn't check for reports. Make sure Kebivo is still running, then press Check again.");expect(button().textContent).toBe('Check again');
    await act(async()=>{button().click()});expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('says when it stopped and restarts the two-minute window on Check again',async()=>{
    vi.useFakeTimers();host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const fetch=vi.fn(async()=>new Response(JSON.stringify({count:0,latest:null})));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);for(let i=0;i<6;i++)await Promise.resolve()});
    await act(async()=>{await vi.advanceTimersByTimeAsync(120_000)});expect(fetch).toHaveBeenCalledTimes(24);
    await act(async()=>{await vi.advanceTimersByTimeAsync(10_000)});expect(fetch).toHaveBeenCalledTimes(24);
    const status=()=>host.querySelector('.first-report [role="status"]')?.textContent;
    expect(status()).toBe('No report yet. Kebivo stopped checking. Press Check again after you send one.');
    await act(async()=>{host.querySelector<HTMLButtonElement>('.first-report button')!.click();await vi.advanceTimersByTimeAsync(0)});expect(fetch).toHaveBeenCalledTimes(25);expect(status()).toBe('Waiting for your first report.');
    await act(async()=>{await vi.advanceTimersByTimeAsync(120_000)});expect(fetch).toHaveBeenCalledTimes(48);expect(status()).toContain('Kebivo stopped checking.');
  });
  it('hides first-report status for sample and archived projects',async()=>{
    vi.useFakeTimers();
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const fetch=vi.fn(async()=>new Response('{}'));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>root.render(<ConnectPanel correctionsEnabled projectId="sample" isSample/>));
    expect(host.querySelector('.first-report')).toBeNull();
    await act(async()=>root.render(<ConnectPanel correctionsEnabled projectId="archived" archived/>));
    expect(host.querySelector('.first-report')).toBeNull();expect(fetch).not.toHaveBeenCalled();
  });
  it('omits the latest-report link when the latest event has no group',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    globalThis.fetch=vi.fn(async input=>String(input).endsWith('/first-report')?new Response(JSON.stringify({count:1,latest:{received_at:new Date().toISOString(),token_name:'support-token',group_id:null}})):new Response('{}')) as typeof fetch;
    await act(async()=>{root.render(<ConnectPanel correctionsEnabled projectId="p1"/>);await new Promise(resolve=>setTimeout(resolve,0));});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Received 1 report, latest from token support-token');
    expect(host.querySelector('a[href="/inbox/groups/null"]')).toBeNull();
    expect(host.querySelector('a[href^="/inbox/groups/"]')).toBeNull();
  });
  it('disables test events for archived projects and reports endpoint errors',async()=>{
    host=document.createElement('div');document.body.append(host);root=createRoot(host);
    const fetch=vi.fn(async()=>new Response(JSON.stringify({detail:'Project is archived.'}),{status:409}));globalThis.fetch=fetch as typeof globalThis.fetch;
    await act(async()=>root.render(<ConnectPanel correctionsEnabled projectId="p1" archived/>));
    const button=host.querySelector<HTMLButtonElement>('button')!;expect(button.disabled).toBe(true);expect(fetch).not.toHaveBeenCalled();
    act(()=>root.render(<ConnectPanel correctionsEnabled projectId="p1"/>));
    await act(async()=>{host.querySelector<HTMLButtonElement>('button')!.click();await new Promise(resolve=>setTimeout(resolve,0));});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Project is archived.');
  });
});
