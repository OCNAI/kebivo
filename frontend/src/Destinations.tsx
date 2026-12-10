import React from "react";
import { ApiError, apiRequest } from "./api";
import { SampleBadge } from "./FirstRun";
type SecretStatus = { set: boolean };
type DestinationConfig = {
  url_origin?: string;
  url_has_path?: boolean;
  auth?: {
    type?: string;
    name?: string;
    token?: SecretStatus;
    value?: SecretStatus;
  };
  signing?: boolean;
  custom_headers?: string[];
  timeout_seconds?: number;
  host?: string;
  port?: number;
  tls_mode?: string;
  username?: string | SecretStatus;
  password?: SecretStatus;
  from?: string;
  to?: string[];
  [key: string]: unknown;
};
type WebhookConfig = DestinationConfig & {
  auth?: NonNullable<DestinationConfig["auth"]>;
  custom_headers?: string[];
};
type SmtpConfig = DestinationConfig & {
  host?: string;
  port?: number;
  tls_mode?: string;
  username?: string | SecretStatus;
  password?: SecretStatus;
  from?: string;
  to?: string[];
};
type InboxConfig = DestinationConfig;
type SlackConfig = DestinationConfig;
type ConfigUpdate = Record<string, unknown>;

type DestinationBase = {
  id: string;
  name: string;
  enabled: boolean;
  delivery_mode: string;
  digest_weekday?: number | null;
  digest_hour?: number | null;
  allow_private_network: boolean;
  is_system: boolean;
  is_sample?: boolean;
  signing_secret?: string;
};
type Destination =
  | (DestinationBase & { type: "webhook"; config: WebhookConfig })
  | (DestinationBase & { type: "slack"; config: SlackConfig })
  | (DestinationBase & { type: "smtp"; config: SmtpConfig })
  | (DestinationBase & { type: "inbox"; config: InboxConfig });
type DestinationKind = "webhook" | "slack" | "smtp";
type UsageProject = { id: string; name: string; fallback_destination_id?: string | null; is_sample?: boolean; archived_at?: string | null };
type UsageRule = { enabled: boolean; destination_ids: string[] };
export function destinationIsUsed(destinationId: string, projects: UsageProject[], rulesByProject: Record<string, UsageRule[]>) {
  return projects.some(project => !project.is_sample && !project.archived_at && (
    project.fallback_destination_id === destinationId ||
    (rulesByProject[project.id] ?? []).some(rule => rule.enabled && rule.destination_ids.includes(destinationId))
  ));
}
type FormData = {
  name: string;
  type: string;
  enabled: boolean;
  delivery_mode: string;
  digest_weekday?: number;
  digest_hour?: number;
  allow_private_network: boolean;
  config: ConfigUpdate;
  secrets: Record<string, string>;
};
const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];
const modeLabel = (mode: string) =>
  mode === "every_occurrence"
    ? "Every report"
    : mode === "weekly_digest"
      ? "Weekly digest"
      : "New groups only";
const scheduleLabel = (item: DestinationBase) =>
  item.delivery_mode === "weekly_digest" &&
  item.digest_weekday != null &&
  item.digest_hour != null
    ? ` (${WEEKDAYS[item.digest_weekday]} ${String(item.digest_hour).padStart(2, "0")}:00)`
    : "";

export function Destinations({ navigate }: { navigate: (url: string) => void }) {
  const [items, setItems] = React.useState<Destination[]>([]);
  const [selected, setSelected] = React.useState<Destination | null>(null);
  const [creating, setCreating] = React.useState(false);
  const [kind, setKind] = React.useState<DestinationKind>("webhook");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [fields, setFields] = React.useState<Record<string, string>>({});
  const [notice, setNotice] = React.useState("");
  const [onceSecret, setOnceSecret] = React.useState("");
  const [privateConfirm, setPrivateConfirm] = React.useState(false);
  const [pendingPrivate, setPendingPrivate] = React.useState(false);
  const [projects, setProjects] = React.useState<UsageProject[]>([]);
  const [rulesByProject, setRulesByProject] = React.useState<Record<string, UsageRule[]>>({});
  const [usageProjectId, setUsageProjectId] = React.useState("");
  const [usageNotice, setUsageNotice] = React.useState("");
  const [choosingUsageProject, setChoosingUsageProject] = React.useState(false);
  const [usageBusy, setUsageBusy] = React.useState(false);
  const [usageLoading, setUsageLoading] = React.useState(true);
  const [usageReady, setUsageReady] = React.useState(false);
  const [tlsNone, setTlsNone] = React.useState(false);
  const [mode, setMode] = React.useState("new_groups_only");
  const [auth, setAuth] = React.useState("none");
  const formRef = React.useRef<HTMLFormElement>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const dialogRef = React.useRef<HTMLElement>(null);
  // A fallback save can finish after another destination has been opened.
  const selectedId = React.useRef<string | undefined>(undefined);
  React.useLayoutEffect(() => {
    selectedId.current = selected?.id;
  }, [selected]);
  // The prompt's buttons disappear when used, so focus moves to what replaces them.
  const usageChoiceRef = React.useRef<HTMLElement | null>(null);
  const usageNoticeRef = React.useRef<HTMLParagraphElement>(null);
  React.useEffect(() => {
    if (choosingUsageProject) usageChoiceRef.current?.focus();
  }, [choosingUsageProject]);
  React.useEffect(() => {
    if (usageNotice && document.activeElement === document.body) usageNoticeRef.current?.focus();
  }, [usageNotice]);
  React.useEffect(() => {
    if (privateConfirm)
      dialogRef.current?.querySelector<HTMLElement>("button")?.focus();
  }, [privateConfirm]);
  const refresh = React.useCallback(async () => {
    try {
      const result = await apiRequest<{ items: Destination[] }>("destinations");
      setItems(result.items ?? []);
      let cursor: string | null = null;
      const projectRows: UsageProject[] = [];
      do {
        const projectPage: { items: UsageProject[]; next_cursor: string | null } = await apiRequest(`projects?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        projectRows.push(...(projectPage.items ?? []));
        cursor = projectPage.next_cursor;
      } while (cursor);
      const ruleEntries = await Promise.all(projectRows.map(async project => {
        const response = await apiRequest<{ items: UsageRule[] }>(`projects/${project.id}/routing-rules`);
        return [project.id, response.items ?? []] as const;
      }));
      setProjects(projectRows);
      setRulesByProject(Object.fromEntries(ruleEntries));
      setUsageReady(true);
    } finally {
      setUsageLoading(false);
    }
  }, []);
  React.useEffect(() => {
    refresh().catch((e: unknown) => setError(message(e)));
  }, [refresh]);
  function startCreate(type: DestinationKind) {
    setPendingPrivate(false);
    setSelected(null);
    setCreating(true);
    setKind(type);
    setTlsNone(false);
    setMode("new_groups_only");
    setAuth("none");
    setFields({});
    setError("");
    setNotice("");
    setOnceSecret("");
    setChoosingUsageProject(false);
    setUsageNotice("");
  }
  async function edit(item: Destination) {
    setPendingPrivate(false);
    setError("");
    setFields({});
    try {
      const fresh = await apiRequest<Destination>(`destinations/${item.id}`);
      setSelected(fresh);
      setCreating(true);
      setKind(fresh.type as DestinationKind);
      setTlsNone(fresh.config.tls_mode === "none");
      setAuth(fresh.config.auth?.type ?? "none");
      setMode(fresh.delivery_mode);
      setNotice("");
      setOnceSecret("");
      setUsageProjectId("");
      setChoosingUsageProject(false);
      setUsageNotice("");
    } catch (e) {
      setError(message(e));
    }
  }
  function parseForm(
    form: HTMLFormElement,
    type: DestinationKind,
  ): FormData {
    const d = new window.FormData(form);
    const get = (key: string) => String(d.get(key) ?? "");
    const config: ConfigUpdate = {
      timeout_seconds: Number(get("timeout_seconds")),
    };
    const secrets: Record<string, string> = {};
    if (type === "webhook") {
      const auth = get("auth");
      config.auth =
        auth === "bearer"
          ? { type: "bearer" }
          : auth === "header"
            ? { type: "header", name: get("header_name") }
            : { type: "none" };
      config.signing = d.has("signing");
      const headers = get("custom_headers")
        .split("\n")
        .map((v) => v.trim())
        .filter(Boolean)
        .map((line) => {
          const ix = line.indexOf(":");
          return ix < 0
            ? [line, ""]
            : [line.slice(0, ix).trim(), line.slice(ix + 1).trim()];
        });
      const customHeaders: Record<string, string | null> = Object.fromEntries(
        headers.filter(([, value]) => value),
      );
      for (const name of d.getAll("clear_custom_header"))
        customHeaders[name as string] = null;
      config.custom_headers = customHeaders;
      if (get("url")) secrets.url = get("url");
      if (auth === "bearer") {
        if (get("token")) secrets.token = get("token");
      }
      if (auth === "header") {
        if (get("header_value")) secrets.header_value = get("header_value");
      }
    } else if (type === "slack") {
      if (get("url")) secrets.url = get("url");
      config.timeout_seconds = Number(get("timeout_seconds"));
    } else {
      config.host = get("host");
      config.port = Number(get("port"));
      config.tls_mode = get("tls_mode");
      config.from = get("from");
      config.to = get("to")
        .split(/[\n,]/)
        .map((v) => v.trim())
        .filter(Boolean);
      if (get("tls_mode") !== "none" && get("username"))
        config.username = get("username");
      if (get("tls_mode") === "none" && d.has("clear_username"))
        config.username = null;
      if (get("tls_mode") !== "none" && get("password"))
        secrets.password = get("password");
    }
    const digest = get("delivery_mode") === "weekly_digest";
    return {
      name: get("name"),
      type,
      enabled: d.has("enabled"),
      delivery_mode: get("delivery_mode"),
      ...(digest && {
        digest_weekday: Number(get("digest_weekday")),
        digest_hour: Number(get("digest_hour")),
      }),
      allow_private_network: d.has("allow_private_network"),
      config,
      secrets,
    };
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !selected &&
      (
        formRef.current?.elements.namedItem(
          "allow_private_network",
        ) as HTMLInputElement
      )?.checked &&
      !pendingPrivate
    ) {
      setPrivateConfirm(true);
      return;
    }
    if (
      selected &&
      (
        formRef.current?.elements.namedItem(
          "allow_private_network",
        ) as HTMLInputElement
      )?.checked &&
      !selected.allow_private_network &&
      !pendingPrivate
    ) {
      setPrivateConfirm(true);
      return;
    }
    setBusy(true);
    setError("");
    setFields({});
    setNotice("");
    try {
      const f = parseForm(event.currentTarget, kind);
      let result: Destination;
      if (selected) {
        // PATCH carries only changed top-level fields; null clears stored secrets.
        const payload: Record<string, unknown> = {};
        if (f.name !== selected.name) payload.name = f.name;
        if (f.enabled !== selected.enabled) payload.enabled = f.enabled;
        if (f.delivery_mode !== selected.delivery_mode)
          payload.delivery_mode = f.delivery_mode;
        if (
          f.digest_weekday !== undefined &&
          f.digest_weekday !== selected.digest_weekday
        )
          payload.digest_weekday = f.digest_weekday;
        if (f.digest_hour !== undefined && f.digest_hour !== selected.digest_hour)
          payload.digest_hour = f.digest_hour;
        if (f.allow_private_network !== selected.allow_private_network)
          payload.allow_private_network = f.allow_private_network;
        const config: ConfigUpdate = {};
        Object.entries(f.config).forEach(([k, v]) => {
          const old = selected.config[k];
          if (k === "custom_headers" && isEmptyObject(v)) return;
          if (JSON.stringify(v) !== JSON.stringify(old)) config[k] = v;
        });
        // URL is encrypted and can only be replaced, never read back.
        if (Object.keys(config).length) payload.config = config;
        const secrets: Record<string, unknown> = { ...f.secrets };
        if (
          (
            event.currentTarget.elements.namedItem(
              "clear_password",
            ) as HTMLInputElement | null
          )?.checked
        )
          secrets.password = null;
        if (
          (
            event.currentTarget.elements.namedItem(
              "clear_token",
            ) as HTMLInputElement | null
          )?.checked
        )
          secrets.token = null;
        if (
          (
            event.currentTarget.elements.namedItem(
              "clear_header_value",
            ) as HTMLInputElement | null
          )?.checked
        )
          secrets.header_value = null;
        if (Object.keys(secrets).length) payload.secrets = secrets;
        result = await apiRequest<Destination>(`destinations/${selected.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      } else
        result = await apiRequest<Destination>("destinations", {
          method: "POST",
          body: JSON.stringify(f),
        });
      setSelected(result);
      setCreating(false);
      setPendingPrivate(false);
      setOnceSecret(result.signing_secret ?? "");
      setNotice(selected ? "Destination saved." : "Destination created.");
      await refresh();
    } catch (e) {
      setError(message(e));
      if (e instanceof ApiError)
        setFields(
          Object.fromEntries(e.fields.map((f) => [f.field, f.message])),
        );
    } finally {
      setBusy(false);
    }
  }
  async function toggle(item: Destination) {
    setBusy(true);
    try {
      await apiRequest(`destinations/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !item.enabled }),
      });
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function test(item: Destination) {
    setBusy(true);
    setNotice("Test send is running…");
    setError("");
    try {
      const result = await apiRequest<{
        outcome: string;
        category?: string;
        http_status?: number | null;
        sanitized_error?: string | null;
        duration_ms?: number;
      }>(`destinations/${item.id}/test`, { method: "POST", body: "{}" });
      setNotice(
        `${result.outcome === "success" ? "Test send: Success" : `Test send: ${result.category ?? result.outcome}`}${result.http_status ? ` · HTTP ${result.http_status}` : ""}${result.sanitized_error ? ` · ${result.sanitized_error}` : ""}${result.duration_ms != null ? ` · ${result.duration_ms} ms` : ""}`,
      );
    } catch (e) {
      setNotice("");
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function rotate(item: Destination) {
    if (
      !window.confirm(
        "Rotate the signing secret? The existing secret will stop working immediately.",
      )
    )
      return;
    setBusy(true);
    try {
      const result = await apiRequest<{ signing_secret: string }>(
        `destinations/${item.id}/rotate-signing-secret`,
        { method: "POST", body: "{}" },
      );
      setOnceSecret(result.signing_secret);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(item: Destination) {
    if (!window.confirm(`Delete “${item.name}”?`)) return;
    setBusy(true);
    try {
      await apiRequest(`destinations/${item.id}`, { method: "DELETE" });
      setSelected(null);
      setNotice("Destination deleted.");
      await refresh();
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === "destination_in_use"
          ? "Disable it instead, or remove it from rules and the fallback first."
          : message(e),
      );
    } finally {
      setBusy(false);
    }
  }
  function openPrivate() {
    previousFocus.current = document.activeElement as HTMLElement;
    setPrivateConfirm(true);
  }
  function confirmPrivate() {
    setPendingPrivate(true);
    setPrivateConfirm(false);
    const toggle = formRef.current?.elements.namedItem(
      "allow_private_network",
    ) as HTMLInputElement | null;
    if (toggle) toggle.checked = true;
  }
  async function assignFallback() {
    if (!selected || !usageProjectId) return;
    const showNotice = (text: string) => {
      if (selectedId.current === selected.id) setUsageNotice(text);
    };
    setUsageBusy(true);
    setError("");
    setUsageNotice("");
    try {
      const current = await apiRequest<UsageProject>(`projects/${usageProjectId}`);
      if (current.fallback_destination_id) {
        setProjects(rows => rows.map(project => project.id === current.id ? current : project));
        showNotice(`${current.name} already has a fallback destination.`);
        return;
      }
      await apiRequest(`projects/${usageProjectId}`, {
        method: "PATCH",
        body: JSON.stringify({ fallback_destination_id: selected.id }),
      });
      setProjects(rows => rows.map(project => project.id === usageProjectId ? { ...project, fallback_destination_id: selected.id } : project));
      showNotice(`${current.name}'s reports will go here when no routing rule matches.`);
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setUsageBusy(false);
    }
  }
  // The built-in inbox lists every report without routing, and sample destinations never send.
  const unused = (item: Destination) =>
    usageReady && !item.is_system && !item.is_sample && !destinationIsUsed(item.id, projects, rulesByProject);
  // `selected` keeps its old state after Enable/Disable in the table; `items` is refreshed.
  const selectedEnabled = (items.find(item => item.id === selected?.id) ?? selected)?.enabled;
  const selectableProjects = projects.filter(project => !project.is_sample && !project.archived_at);
  return (
    <main className="dashboard-main">
      <section className="dashboard" aria-labelledby="destinations-title">
        <div className="dashboard-heading">
          <div>
            <div className="eyebrow">ADMINISTRATION</div>
            <h1 id="destinations-title" tabIndex={-1}>
              Destinations
            </h1>
            <p className="subtle">Manage where feedback is delivered.</p>
          </div>
          <div className="button-row">
            <button onClick={() => startCreate("webhook")}>New webhook</button>
            <button
              className="quiet-button"
              onClick={() => startCreate("slack")}
            >
              New Slack
            </button>
            <button
              className="quiet-button"
              onClick={() => startCreate("smtp")}
            >
              New SMTP
            </button>
          </div>
        </div>
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        {usageLoading && <p role="status" className="subtle">Checking where destinations are used…</p>}
        <p role="status" className="notice">
          {notice}
        </p>
        <section
          className="panel destination-list"
          aria-label="Configured destinations"
        >
          <span id="sample-destination-row-help" className="sr-only">Sample destinations never send requests, even if you change the URL.</span>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>State</th>
                  <th>Delivery mode</th>
                  <th>Endpoint origin</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <th scope="row">
                      {item.name} {item.is_sample && <SampleBadge />}
                      {item.is_system && (
                        <small className="system-mark">System inbox</small>
                      )}
                      {unused(item) && <small>Nothing is sent here yet</small>}
                    </th>
                    <td>
                      {item.type === "webhook"
                        ? "Webhook"
                        : item.type === "slack"
                          ? "Slack"
                        : item.type === "smtp"
                          ? "SMTP"
                          : "Built-in inbox"}
                    </td>
                    <td>{item.enabled ? "Enabled" : "Disabled"}</td>
                    <td>
                      {modeLabel(item.delivery_mode)}
                      {scheduleLabel(item)}
                    </td>
                    <td>
                      {item.type === "webhook" || item.type === "slack"
                        ? `${item.config.url_origin ?? ""}${item.config.url_has_path ? " · path hidden" : ""}`
                        : "—"}
                    </td>
                    <td>
                      <div className="button-row">
                        <button className="text-button" onClick={() => { setSelected(item); setCreating(false); setUsageProjectId(""); setChoosingUsageProject(false); setUsageNotice(""); }}>View</button>
                        {item.is_system ? (
                          <button
                            className="text-button"
                            disabled={busy}
                            onClick={() => void toggle(item)}
                          >
                            {item.enabled ? "Disable" : "Enable"}
                          </button>
                        ) : (
                          <>
                            <button
                              className="text-button"
                              onClick={() => void edit(item)}
                            >
                              Edit
                            </button>
                            <button
                              className="text-button"
                              disabled={busy || item.is_sample}
                              aria-describedby={item.is_sample ? "sample-destination-row-help" : undefined}
                              onClick={() => void test(item)}
                            >
                              Test
                            </button>
                            <button
                              className="text-button"
                              onClick={() => void toggle(item)}
                            >
                              {item.enabled ? "Disable" : "Enable"}
                            </button>
                            <button
                              className="text-button"
                              onClick={() => void remove(item)}
                            >
                              Delete
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!items.length && (
            <p className="empty-inline">No destinations yet.</p>
          )}
        </section>
        {selected && !creating && (
          <section className="panel" aria-labelledby="detail-title">
            <div className="panel-heading">
              <h2 id="detail-title">{selected.name} {selected.is_sample && <SampleBadge />}</h2>
              <div className="button-row">
                {!selected.is_system && (
                  <button
                    className="quiet-button"
                    onClick={() => void edit(selected)}
                  >
                    Edit
                  </button>
                )}
                {selected.type === "webhook" && selected.config.signing && (
                  <button
                    className="quiet-button"
                    onClick={() => void rotate(selected)}
                  >
                    Rotate signing secret
                  </button>
                )}
              </div>
            </div>
            <p id="destination-sample-note">
              {selected.type === "webhook" || selected.type === "slack"
                ? `${selected.config.url_origin ?? ""} · path hidden`
                : selected.type.toUpperCase()}{" "}
              · {modeLabel(selected.delivery_mode)}
              {scheduleLabel(selected)}
              {!selectedEnabled && " · Disabled"}
            </p>
            {(unused(selected) || Boolean(usageNotice)) && (
              <div className="empty-card unused-destination" role="group" aria-labelledby="unused-destination-title">
                <h3 id="unused-destination-title">{unused(selected) ? "Nothing is sent here yet" : "Reports are routed here"}</h3>
                <p>{unused(selected) ? "Choose a project to use this destination as its fallback. It will receive reports when no routing rule matches." : "This destination is used by a project's routing."}</p>
                {unused(selected) && (!selectedEnabled ? (
                  <p className="inline-note">Enable this destination first.</p>
                ) : !choosingUsageProject ? (
                  <button onClick={() => { setChoosingUsageProject(true); setUsageProjectId(""); setUsageNotice(""); }}>Send a project's reports here</button>
                ) : !selectableProjects.length ? (
                  <p className="inline-note" tabIndex={-1} ref={node => { usageChoiceRef.current = node; }}>Create a project on the Dashboard first.</p>
                ) : (
                  <div className="destination-project-choice">
                    <label htmlFor="destination-project">Project</label>
                    <select id="destination-project" ref={node => { usageChoiceRef.current = node; }} value={usageProjectId} onChange={event => { setUsageProjectId(event.target.value); setUsageNotice(""); }}>
                      <option value="">Choose a project</option>
                      {selectableProjects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
                    </select>
                    {usageProjectId && projects.find(project => project.id === usageProjectId)?.fallback_destination_id ? (
                      <p className="inline-note">This project already has a fallback destination. <a href={`/?project=${encodeURIComponent(usageProjectId)}#routing`} onClick={event => { event.preventDefault(); navigate(`/?project=${encodeURIComponent(usageProjectId)}#routing`); }}>Open this project's routing</a></p>
                    ) : (
                      <button disabled={!usageProjectId || usageBusy} onClick={() => void assignFallback()}>{usageBusy ? "Saving…" : "Use as fallback destination"}</button>
                    )}
                  </div>
                ))}
                {usageNotice && <p role="status" className="inline-note" tabIndex={-1} ref={usageNoticeRef}>{usageNotice}</p>}
              </div>
            )}
            {selected.is_sample && <p id="sample-destination-help" className="subtle">Sample destinations never send requests, even if you change the URL.</p>}
            {!selected.is_system && (
              <div className="button-row">
                <button disabled={selected.is_sample} aria-describedby={selected.is_sample ? "sample-destination-help" : undefined} onClick={() => void test(selected)}>Test send</button>
                <button
                  className="danger-button"
                  onClick={() => void remove(selected)}
                >
                  Delete
                </button>
              </div>
            )}
          </section>
        )}
        {onceSecret && (
          <section className="secret-reveal" role="alert">
            <strong>Signing secret · shown once</strong>
            <p>
              Copy and store this secret securely. It will not be shown again.
            </p>
            <div className="copy-row">
              <input aria-label="Signing secret" readOnly value={onceSecret} />
              <button
                type="button"
                onClick={() => void navigator.clipboard?.writeText(onceSecret)}
              >
                Copy
              </button>
              <button
                type="button"
                className="quiet-button"
                onClick={() => setOnceSecret("")}
              >
                Dismiss
              </button>
            </div>
          </section>
        )}
        {creating && (
          <section className="panel" aria-labelledby="destination-form-title">
            <h2 id="destination-form-title">
              {selected
                ? "Edit destination"
                : `Create ${kind === "smtp" ? "SMTP" : kind === "slack" ? "Slack" : "webhook"} destination`}
            </h2>
            <form
              ref={formRef}
              className="destination-form"
              onSubmit={submit}
              noValidate
            >
              <Field
                name="name"
                label="Name"
                initial={selected?.name}
                error={fields.name}
              />
              <label className="checkbox-row">
                <input
                  name="enabled"
                  type="checkbox"
                  defaultChecked={selected?.enabled ?? true}
                />{" "}
                Enabled
              </label>
              <label htmlFor="delivery_mode">Delivery mode</label>
              <select
                id="delivery_mode"
                name="delivery_mode"
                value={mode}
                onChange={(e) => setMode(e.target.value)}
              >
                <option value="new_groups_only">New groups only</option>
                <option value="every_occurrence">Every report</option>
                <option value="weekly_digest">Weekly digest</option>
              </select>
              <p className="help-text">New groups only sends for new or reopened groups. Every report sends an individual notification. Reopening a group sends a new notification in either mode. Weekly digest sends one message a week with the top open groups instead.</p>
              {mode === "weekly_digest" && (
                <>
                  <label htmlFor="digest_weekday">Digest day</label>
                  <select
                    id="digest_weekday"
                    name="digest_weekday"
                    defaultValue={selected?.digest_weekday ?? 0}
                  >
                    {WEEKDAYS.map((day, index) => (
                      <option key={day} value={index}>
                        {day}
                      </option>
                    ))}
                  </select>
                  <label htmlFor="digest_hour">Digest hour</label>
                  <select
                    id="digest_hour"
                    name="digest_hour"
                    defaultValue={selected?.digest_hour ?? 9}
                    aria-describedby="digest-hour-help"
                  >
                    {Array.from({ length: 24 }, (_, hour) => (
                      <option key={hour} value={hour}>
                        {String(hour).padStart(2, "0")}:00
                      </option>
                    ))}
                  </select>
                  <p id="digest-hour-help" className="help-text">
                    Server time: UTC unless the container sets TZ. Weeks with nothing to report send nothing.
                  </p>
                  {fields.digest_weekday && (
                    <small className="field-error">{fields.digest_weekday}</small>
                  )}
                  {fields.digest_hour && (
                    <small className="field-error">{fields.digest_hour}</small>
                  )}
                </>
              )}
              {kind === "slack" ? (
                <>
                  <Field
                    name="url"
                    label="Slack incoming-webhook URL"
                    type="url"
                    initial=""
                    placeholder={
                      selected
                        ? `${selected.config.url_origin ?? ""} · path hidden`
                        : "https://hooks.slack.com/services/..."
                    }
                    error={fields.url}
                    help={
                      selected
                        ? "The saved URL is masked. Enter a replacement URL to change it."
                        : "Use an incoming-webhook URL from Slack. It is encrypted and never shown again."
                    }
                  />
                  <Field
                    name="timeout_seconds"
                    label="Timeout (seconds)"
                    type="number"
                    initial={selected?.config.timeout_seconds ?? 10}
                    error={fields.timeout_seconds}
                  />
                </>
              ) : kind === "webhook" ? (
                <>
                  <Field
                    name="url"
                    label="URL"
                    type="url"
                    initial=""
                    placeholder={
                      selected
                        ? `${selected.config.url_origin ?? ""} · path hidden`
                        : ""
                    }
                    error={fields.url}
                    help={
                      selected
                        ? "The saved URL path is hidden. Enter a replacement URL to change it."
                        : undefined
                    }
                  />
                  {selected && (
                    <p className="secret-controls">
                      Saved ·{" "}
                      <label className="replace-label">
                        Replace
                        <input name="url_replace" type="checkbox" />
                      </label>
                    </p>
                  )}
                  <label htmlFor="auth">Authentication</label>
                  <select
                    id="auth"
                    name="auth"
                    value={auth}
                    onChange={(e) => setAuth(e.target.value)}
                  >
                    <option value="none">None</option>
                    <option value="bearer">Bearer token</option>
                    <option value="header">Custom header</option>
                  </select>
                  {((auth === "bearer" && selected?.config.auth?.token?.set) ||
                    (auth === "header" &&
                      selected?.config.auth?.value?.set)) && (
                    <p className="secret-controls">Saved · Replace · Clear</p>
                  )}
                  {auth === "bearer" && (
                    <Field
                      name="token"
                      label="Bearer token"
                      type="password"
                      error={fields.token}
                    />
                  )}
                  {auth === "header" && (
                    <>
                      <Field
                        name="header_name"
                        label="Custom header name"
                        initial={selected?.config.auth?.name}
                        error={fields["auth.name"]}
                      />
                      <Field
                        name="header_value"
                        label="Custom header value"
                        type="password"
                        error={fields["auth.value"]}
                      />
                    </>
                  )}
                  {auth === "bearer" && selected?.config.auth?.token?.set && (
                    <label className="checkbox-row">
                      <input name="clear_token" type="checkbox" /> Clear bearer
                      token
                    </label>
                  )}
                  {auth === "header" && selected?.config.auth?.value?.set && (
                    <label className="checkbox-row">
                      <input name="clear_header_value" type="checkbox" /> Clear
                      header value
                    </label>
                  )}
                  <label htmlFor="custom_headers">
                    Custom headers (one Name: value per line, up to 10)
                  </label>
                  <textarea
                    id="custom_headers"
                    name="custom_headers"
                    rows={3}
                    defaultValue=""
                    placeholder={(selected?.config.custom_headers ?? [])
                      .map((x: string) => `${x}: [saved]`)
                      .join("\n")}
                  />
                  {(selected?.config.custom_headers ?? []).map(
                    (name: string) => (
                      <label className="checkbox-row" key={name}>
                        <input
                          type="checkbox"
                          name="clear_custom_header"
                          value={name}
                        />{" "}
                        Clear saved {name}
                      </label>
                    ),
                  )}
                  <label className="checkbox-row">
                    <input
                      name="signing"
                      type="checkbox"
                      defaultChecked={selected?.config.signing ?? false}
                    />{" "}
                    Sign webhook requests
                  </label>
                  <Field
                    name="timeout_seconds"
                    label="Timeout (seconds)"
                    type="number"
                    initial={selected?.config.timeout_seconds ?? 10}
                    error={fields.timeout_seconds}
                  />
                </>
              ) : (
                <>
                  <Field
                    name="host"
                    label="Host"
                    initial={selected?.config.host}
                    error={fields.host}
                  />
                  <Field
                    name="port"
                    label="Port"
                    type="number"
                    initial={selected?.config.port ?? 587}
                    error={fields.port}
                  />
                  <label htmlFor="tls_mode">TLS mode</label>
                  <select
                    id="tls_mode"
                    name="tls_mode"
                    defaultValue={selected?.config.tls_mode ?? "starttls"}
                    onChange={(e) => {
                      setTlsNone(e.target.value === "none");
                      const form = e.currentTarget.form;
                      if (e.target.value === "none") {
                        (
                          form?.elements.namedItem(
                            "username",
                          ) as HTMLInputElement
                        ).value = "";
                        (
                          form?.elements.namedItem(
                            "password",
                          ) as HTMLInputElement
                        ).value = "";
                      }
                    }}
                  >
                    <option value="starttls">STARTTLS</option>
                    <option value="implicit_tls">Implicit TLS</option>
                    <option value="none">None (private relay only)</option>
                  </select>
                  <p className="inline-note">
                    TLS None is for a relay on a private network only and needs
                    Allow private network. Username and password are hidden and
                    cleared when selected.
                  </p>
                  {!tlsNone && (
                    <>
                      <Field
                        name="username"
                        label="Username"
                        initial={
                          typeof selected?.config.username === "string"
                            ? selected.config.username
                            : ""
                        }
                        error={fields.username}
                      />
                      <SecretField
                        name="password"
                        label="Password"
                        saved={Boolean(selected?.config.password?.set)}
                        error={fields.password}
                      />
                    </>
                  )}
                  {selected?.config.password?.set && (
                    <label className="checkbox-row">
                      <input name="clear_password" type="checkbox" /> Clear
                      password
                    </label>
                  )}
                  {tlsNone && selected?.config.username && (
                    <label className="checkbox-row">
                      <input name="clear_username" type="checkbox" /> Clear
                      saved username
                    </label>
                  )}
                  <Field
                    name="from"
                    label="Sender address"
                    initial={selected?.config.from}
                    error={fields.from}
                  />
                  <label htmlFor="to">Recipients (1–20, one per line)</label>
                  <textarea
                    id="to"
                    name="to"
                    rows={3}
                    defaultValue={(selected?.config.to ?? []).join("\n")}
                    aria-describedby={fields.to ? "err-to" : undefined}
                  />
                  {fields.to && (
                    <small id="err-to" className="field-error">
                      {fields.to}
                    </small>
                  )}
                  <Field
                    name="timeout_seconds"
                    label="Timeout (seconds)"
                    type="number"
                    initial={selected?.config.timeout_seconds ?? 15}
                    error={fields.timeout_seconds}
                  />
                </>
              )}
              {kind !== "slack" && (
                <>
                  <label className="checkbox-row">
                    <input
                      name="allow_private_network"
                      type="checkbox"
                      defaultChecked={selected?.allow_private_network ?? false}
                      onChange={(e) => {
                        if (e.target.checked && !pendingPrivate) {
                          e.target.checked = false;
                          openPrivate();
                        }
                      }}
                    />{" "}
                    Allow private network
                  </label>
                  <p className="help-text">
                    {kind === "smtp"
                      ? "Needed for a relay on a private or loopback address, a non-standard port, or TLS None."
                      : "Only enable for a trusted private endpoint."}
                  </p>
                </>
              )}
              <div className="button-row">
                <button disabled={busy}>
                  {busy
                    ? "Saving…"
                    : selected
                      ? "Save changes"
                      : "Create destination"}
                </button>
                <button
                  type="button"
                  className="quiet-button"
                  onClick={() => {
                    setCreating(false);
                    setPendingPrivate(false);
                    setFields({});
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          </section>
        )}
        {privateConfirm && (
          <div className="dialog-backdrop">
            <section
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="private-title"
              className="confirm-dialog"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setPrivateConfirm(false);
                  previousFocus.current?.focus();
                }
              }}
            >
              <h2 id="private-title">Allow private network access?</h2>
              <p>
                This destination may reach internal services. Metadata and
                link-local addresses remain blocked.
              </p>
              <div className="button-row">
                <button onClick={confirmPrivate}>Allow private network</button>
                <button
                  className="quiet-button"
                  onClick={() => {
                    setPrivateConfirm(false);
                    previousFocus.current?.focus();
                  }}
                >
                  Cancel
                </button>
              </div>
            </section>
          </div>
        )}
      </section>
    </main>
  );
}
function Field({
  name,
  label,
  type = "text",
  initial = "",
  error,
  help,
  placeholder,
}: {
  name: string;
  label: string;
  type?: string;
  initial?: string | number;
  error?: string;
  help?: string;
  placeholder?: string;
}) {
  const id = `dest-${name}`;
  const errorId = `err-${name}`;
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        type={type}
        defaultValue={initial}
        placeholder={placeholder}
        aria-invalid={Boolean(error)}
        aria-describedby={
          [help ? `${id}-help` : "", error ? errorId : ""]
            .filter(Boolean)
            .join(" ") || undefined
        }
      />
      {help && (
        <small id={`${id}-help`} className="subtle">
          {help}
        </small>
      )}
      {error && (
        <small id={errorId} className="field-error">
          {error}
        </small>
      )}
    </>
  );
}
function SecretField({
  name,
  label,
  saved,
  error,
}: {
  name: string;
  label: string;
  saved: boolean;
  error?: string;
}) {
  return (
    <>
      <label htmlFor={`dest-${name}`}>{label}</label>
      {saved && <p className="secret-controls">Saved · Replace · Clear</p>}
      <input
        id={`dest-${name}`}
        type="password"
        name={name}
        autoComplete="new-password"
        aria-describedby={error ? `err-${name}` : undefined}
      />
      {error && (
        <small className="field-error" id={`err-${name}`}>
          {error}
        </small>
      )}
    </>
  );
}
function message(error: unknown) {
  return error instanceof ApiError && error.status === 401
    ? "Your session has expired. Sign in again to continue."
    : error instanceof Error
      ? error.message
      : "Something went wrong.";
}
function isEmptyObject(value: unknown): value is Record<string, never> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  );
}
