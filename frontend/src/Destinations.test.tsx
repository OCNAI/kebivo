import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { destinationIsUsed, Destinations } from "./Destinations";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const inbox = {
  id: "inbox",
  name: "Built-in inbox",
  type: "inbox",
  enabled: true,
  delivery_mode: "new_groups_only",
  allow_private_network: false,
  is_system: true,
  config: {},
};
const hook = {
  id: "hook",
  name: "Events",
  type: "webhook",
  enabled: true,
  delivery_mode: "new_groups_only",
  allow_private_network: false,
  is_system: false,
  config: {
    url_origin: "https://example.test",
    url_has_path: true,
    auth: { type: "none" },
    signing: false,
    custom_headers: ["X-Token"],
    custom_header_secrets: { "X-Token": { set: true } },
    timeout_seconds: 10,
  },
};
const smtp = {
  id: "smtp",
  name: "Mail relay",
  type: "smtp",
  enabled: true,
  delivery_mode: "new_groups_only",
  allow_private_network: false,
  is_system: false,
  config: {
    host: "mail.example.test",
    port: 587,
    tls_mode: "starttls",
    username: { set: true },
    password: { set: true },
    from: "sender@example.test",
    to: ["recipient@example.test"],
    timeout_seconds: 15,
  },
};
const slack = {
  id: "slack",
  name: "Team updates",
  type: "slack",
  enabled: true,
  delivery_mode: "new_groups_only",
  allow_private_network: false,
  is_system: false,
  config: {
    url: { set: true },
    url_origin: "https://hooks.slack.com",
    url_has_path: true,
    timeout_seconds: 10,
  },
};
describe("Destinations admin UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  let requests: { path: string; method: string; body: string }[] = [];
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    requests = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input),
        method = String(init?.method ?? "GET"),
        body = String(init?.body ?? "");
      requests.push({ path, method, body });
      if (path.endsWith("/destinations") && method === "POST") {
        const payload = JSON.parse(body);
        return new Response(
          JSON.stringify({
            ...(payload.type === "slack" ? slack : hook),
            id: "new",
            name: payload.name,
            signing_secret: payload.type === "webhook" ? "once-only" : undefined,
          }),
        );
      }
      if (path.endsWith("/destinations"))
        return new Response(JSON.stringify({ items: [inbox, hook, smtp, slack] }));
      if (path.endsWith("/destinations/hook") && method === "GET")
        return new Response(JSON.stringify(hook));
      if (path.endsWith("/destinations/hook") && method === "PATCH")
        return new Response(JSON.stringify(hook));
      if (path.endsWith("/destinations/smtp") && method === "GET")
        return new Response(JSON.stringify(smtp));
      if (path.endsWith("/destinations/smtp") && method === "PATCH")
        return new Response(JSON.stringify(smtp));
      if (path.endsWith("/destinations/slack") && method === "GET")
        return new Response(JSON.stringify(slack));
      if (path.endsWith("/destinations/slack") && method === "PATCH")
        return new Response(JSON.stringify(slack));
      if (path.endsWith("/destinations/new") && method === "GET")
        return new Response(JSON.stringify({ ...slack, id: "new" }));
      if (path.endsWith("/test"))
        return new Response(
          JSON.stringify({
            outcome: "permanent",
            category: "timeout",
            sanitized_error: "Timed out safely",
            http_status: null,
            duration_ms: 15,
          }),
        );
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });
  async function render() {
    await act(async () => {
      root.render(<Destinations navigate={() => {}} />);
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  it("marks destinations used by enabled rules or project fallbacks", () => {
    expect(destinationIsUsed("fallback", [{ id: "p1", name: "Project", fallback_destination_id: "fallback" }], {})).toBe(true);
    expect(destinationIsUsed("rule-target", [{ id: "p2", name: "Other" }], { p2: [{ enabled: true, destination_ids: ["rule-target"] }] })).toBe(true);
    expect(destinationIsUsed("disabled-target", [{ id: "p2", name: "Other" }], { p2: [{ enabled: false, destination_ids: ["disabled-target"] }] })).toBe(false);
  });
  it("sets an unused destination as a project's fallback", async () => {
    let fallback: string | null = null;
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input), method = String(init?.method ?? "GET");
      if (path.endsWith("/destinations")) return new Response(JSON.stringify({ items: [hook] }));
      if (path.endsWith("/projects?limit=100")) return new Response(JSON.stringify({ items: [{ id: "p1", name: "Support", fallback_destination_id: fallback }], next_cursor: null }));
      if (path.endsWith("/projects/p1/routing-rules")) return new Response(JSON.stringify({ items: [] }));
      if (path.endsWith("/projects/p1") && method === "PATCH") { fallback = JSON.parse(String(init?.body)).fallback_destination_id; return new Response("{}"); }
      if (path.endsWith("/projects/p1")) return new Response(JSON.stringify({ id: "p1", name: "Support", fallback_destination_id: fallback }));
      return new Response("{}");
    }) as typeof fetch;
    await render();
    expect(container.textContent).toContain("Nothing is sent here yet");
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "View")!.click(); });
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Send a project's reports here")!.click(); });
    const select = container.querySelector<HTMLSelectElement>("#destination-project")!;
    await act(async () => { select.value = "p1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Use as fallback destination")!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(fallback).toBe("hook");
    expect(container.textContent).toContain("Support's reports will go here");
  });
  it("links to routing without replacing an existing project fallback", async () => {
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input), method = String(init?.method ?? "GET");
      if (path.endsWith("/destinations")) return new Response(JSON.stringify({ items: [hook] }));
      if (path.endsWith("/projects?limit=100")) return new Response(JSON.stringify({ items: [{ id: "p1", name: "Support", fallback_destination_id: "other" }], next_cursor: null }));
      if (path.endsWith("/projects/p1/routing-rules")) return new Response(JSON.stringify({ items: [] }));
      if (path.endsWith("/projects/p1") && method === "PATCH") throw new Error("must not replace fallback");
      if (path.endsWith("/projects/p1")) return new Response(JSON.stringify({ id: "p1", name: "Support", fallback_destination_id: "other" }));
      return new Response("{}");
    }) as typeof fetch;
    const navigate = vi.fn();
    await act(async () => { root.render(<Destinations navigate={navigate} />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "View")!.click(); });
    await act(async () => { [...container.querySelectorAll("button")].find(button => button.textContent === "Send a project's reports here")!.click(); });
    const select = container.querySelector<HTMLSelectElement>("#destination-project")!;
    await act(async () => { select.value = "p1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    const link = container.querySelector<HTMLAnchorElement>('a[href="/?project=p1#routing"]')!;
    expect(link).not.toBeNull();
    await act(async () => { link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(navigate).toHaveBeenCalledWith("/?project=p1#routing");
  });
  const press = async (label: string, scope: ParentNode = container) => {
    await act(async () => {
      [...scope.querySelectorAll("button")].find(button => button.textContent === label)!.click();
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };
  function serve(destinations: (typeof hook | typeof inbox)[]) {
    let fallback: string | null = null;
    globalThis.fetch = vi.fn(async (input, init) => {
      const path = String(input), method = String(init?.method ?? "GET");
      const project = { id: "p1", name: "Support", fallback_destination_id: fallback };
      const one = destinations.findIndex(item => path.endsWith(`/destinations/${item.id}`));
      if (one >= 0) {
        if (method === "PATCH") destinations[one] = { ...destinations[one], ...JSON.parse(String(init?.body)) };
        return new Response(JSON.stringify(destinations[one]));
      }
      if (path.endsWith("/destinations")) return new Response(JSON.stringify({ items: destinations }));
      if (path.endsWith("/projects?limit=100")) return new Response(JSON.stringify({ items: [project], next_cursor: null }));
      if (path.endsWith("/projects/p1/routing-rules")) return new Response(JSON.stringify({ items: [] }));
      if (path.endsWith("/projects/p1")) {
        if (method === "PATCH") fallback = JSON.parse(String(init?.body)).fallback_destination_id;
        return new Response(JSON.stringify({ ...project, fallback_destination_id: fallback }));
      }
      return new Response("{}");
    }) as typeof fetch;
  }
  const detail = () => container.querySelector<HTMLElement>('[aria-labelledby="detail-title"]')!;
  it("asks to enable a disabled destination before using it as a fallback", async () => {
    serve([hook]);
    await render();
    await press("View");
    await press("Send a project's reports here");
    await press("Disable");
    expect(detail().textContent).toContain("Disabled");
    expect(detail().textContent).toContain("Enable this destination first");
    expect(detail().textContent).not.toContain("Use as fallback destination");
    expect(detail().textContent).not.toContain("Send a project's reports here");
    await press("Enable");
    expect(detail().textContent).not.toContain("Enable this destination first");
  });
  it("offers no Edit button when viewing the system inbox", async () => {
    serve([inbox]);
    await render();
    await press("View");
    expect([...detail().querySelectorAll("button")].map(button => button.textContent)).not.toContain("Edit");
  });
  const chooseProject = async () => {
    const select = container.querySelector<HTMLSelectElement>("#destination-project")!;
    await act(async () => { select.value = "p1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  it("drops the notice from a slow save once another destination is open", async () => {
    serve([hook, { ...hook, id: "other", name: "Other" }]);
    const respond = globalThis.fetch;
    let finishSave = () => {};
    const held = new Promise<void>(resolve => { finishSave = resolve; });
    globalThis.fetch = vi.fn(async (input, init) => {
      if (init?.method === "PATCH") await held;
      return respond(input, init);
    }) as typeof fetch;
    await render();
    await press("View");
    await press("Send a project's reports here");
    await chooseProject();
    await press("Use as fallback destination");
    await press("View", container.querySelectorAll("tbody tr")[1]);
    await act(async () => { finishSave(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(detail().textContent).toContain("Other");
    expect(detail().textContent).not.toContain("Support's reports will go here");
  });
  it("moves focus to the project select, then to the success notice", async () => {
    serve([hook]);
    await render();
    await press("View");
    await press("Send a project's reports here");
    expect(document.activeElement?.id).toBe("destination-project");
    await chooseProject();
    await press("Use as fallback destination");
    expect(document.activeElement?.textContent).toContain("Support's reports will go here");
  });
  it.each([
    { moveFocus: false, outcome: "moves focus to the success notice" },
    { moveFocus: true, outcome: "keeps focus on Test send" },
  ])("$outcome after a slow fallback save", async ({ moveFocus }) => {
    serve([hook]);
    const respond = globalThis.fetch;
    let finishSave = () => {};
    const held = new Promise<void>(resolve => { finishSave = resolve; });
    globalThis.fetch = vi.fn(async (input, init) => {
      if (init?.method === "PATCH") await held;
      return respond(input, init);
    }) as typeof fetch;
    await render();
    await press("View");
    await press("Send a project's reports here");
    await chooseProject();
    const save = [...detail().querySelectorAll("button")].find(button => button.textContent === "Use as fallback destination")!;
    save.focus();
    await press("Use as fallback destination");
    const testSend = [...detail().querySelectorAll("button")].find(button => button.textContent === "Test send")!;
    if (moveFocus) testSend.focus();
    await act(async () => { finishSave(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.activeElement).toBe(moveFocus ? testSend : detail().querySelector('[role="status"]'));
  });
  it("does not carry the fallback notice over to another destination", async () => {
    serve([hook, { ...hook, id: "other", name: "Other" }]);
    await render();
    await press("View");
    await press("Send a project's reports here");
    const select = container.querySelector<HTMLSelectElement>("#destination-project")!;
    await act(async () => { select.value = "p1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await press("Use as fallback destination");
    expect(detail().textContent).toContain("Support's reports will go here");
    await press("Edit", container.querySelectorAll("tbody tr")[1]);
    await act(async () => { container.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(detail().textContent).toContain("Other");
    expect(detail().textContent).not.toContain("Support's reports will go here");
  });
  it("renders destination types, masked URL origin and system inbox actions", async () => {
    await render();
    expect(container.textContent).toContain("Built-in inbox");
    expect(container.textContent).toContain("Webhook");
    expect(container.textContent).toContain("Slack");
    expect(container.textContent).toContain("https://hooks.slack.com · path hidden");
    expect(container.textContent).toContain(
      "https://example.test · path hidden",
    );
    expect(container.textContent).toContain("System inbox");
    expect(container.querySelector("tbody tr")?.textContent).toContain(
      "Disable",
    );
  });
  it("creates Slack with an encrypted URL and supports test send", async () => {
    await render();
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "New Slack")!
        .click();
    });
    expect(container.textContent).toContain("Create Slack destination");
    expect(
      container.querySelector('input[name="allow_private_network"]'),
    ).toBeNull();
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="name"]')!.value =
        "Team updates";
      container
        .querySelector<HTMLInputElement>('input[name="name"]')!
        .dispatchEvent(new Event("input", { bubbles: true }));
      container.querySelector<HTMLInputElement>('input[name="url"]')!.value =
        "https://hooks.slack.com/services/T123/B456/secret";
      container
        .querySelector<HTMLInputElement>('input[name="url"]')!
        .dispatchEvent(new Event("input", { bubbles: true }));
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    const post = requests.find(
      (request) => request.method === "POST" && request.path.endsWith("/destinations"),
    );
    expect(JSON.parse(post!.body)).toMatchObject({
      type: "slack",
      config: { timeout_seconds: 10 },
      secrets: { url: "https://hooks.slack.com/services/T123/B456/secret" },
    });
    expect(container.textContent).toContain("https://hooks.slack.com · path hidden");
    expect(container.textContent).not.toContain(
      "https://hooks.slack.com/services/T123/B456/secret",
    );
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Test send")!
        .click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(
      requests.some(
        (request) =>
          request.method === "POST" && request.path.endsWith("/destinations/new/test"),
      ),
    ).toBe(true);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".panel-heading button")!.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const url = container.querySelector<HTMLInputElement>('input[name="url"]')!;
    expect(url.value).toBe("");
    expect(url.placeholder).toBe("https://hooks.slack.com · path hidden");
  });
  it("schedules a weekly digest with a day and hour", async () => {
    await render();
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "New Slack")!
        .click();
    });
    expect(container.querySelector('select[name="digest_hour"]')).toBeNull();
    const choose = (name: string, value: string) => {
      const select = container.querySelector<HTMLSelectElement>(
        `select[name="${name}"]`,
      )!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    };
    await act(async () => {
      choose("delivery_mode", "weekly_digest");
    });
    expect(container.textContent).toContain("Server time: UTC unless the container sets TZ. Weeks with nothing to report send nothing.");
    await act(async () => {
      container.querySelector<HTMLInputElement>('input[name="name"]')!.value =
        "Weekly";
      container.querySelector<HTMLInputElement>('input[name="url"]')!.value =
        "https://hooks.slack.com/services/T123/B456/secret";
      choose("digest_weekday", "4");
      choose("digest_hour", "16");
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    const post = requests.find(
      (request) => request.method === "POST" && request.path.endsWith("/destinations"),
    );
    expect(JSON.parse(post!.body)).toMatchObject({
      delivery_mode: "weekly_digest",
      digest_weekday: 4,
      digest_hour: 16,
    });
  });
  it("creates a webhook and clears the one-time secret when dismissed", async () => {
    await render();
    await act(async () => {
      container.querySelector("button")!.click();
    });
    const inputs = container.querySelectorAll<HTMLInputElement>("input");
    const name = [...inputs].find((x) => x.name === "name")!;
    const url = [...inputs].find((x) => x.name === "url")!;
    await act(async () => {
      name.value = "New endpoint";
      name.dispatchEvent(new Event("input", { bubbles: true }));
      url.value = "https://hooks.example.test/path";
      url.dispatchEvent(new Event("input", { bubbles: true }));
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await new Promise((r) => setTimeout(r, 0));
    });
    const post = requests.find(
      (x) => x.method === "POST" && x.path.endsWith("/destinations"),
    );
    expect(JSON.parse(post!.body).secrets.url).toBe(
      "https://hooks.example.test/path",
    );
    expect(container.textContent).toContain("Signing secret · shown once");
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Dismiss")!
        .click();
    });
    expect(container.textContent).not.toContain("once-only");
  });
  it("requires private-network confirmation before enabling the option", async () => {
    await render();
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLInputElement>('input[name="allow_private_network"]')!
        .click();
    });
    expect(container.textContent).toContain(
      "Metadata and link-local addresses remain blocked",
    );
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Allow private network")!
        .click();
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(
      container.querySelector<HTMLInputElement>(
        'input[name="allow_private_network"]',
      )!.checked,
    ).toBe(true);
  });
  it("hides and clears SMTP credentials when TLS is None", async () => {
    await render();
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "New SMTP")!
        .click();
    });
    const tls = container.querySelector<HTMLSelectElement>(
      'select[name="tls_mode"]',
    )!;
    await act(async () => {
      tls.value = "none";
      tls.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('input[name="username"]')).toBeNull();
    expect(container.querySelector('input[name="password"]')).toBeNull();
    expect(container.textContent).toContain("private relay only");
  });
  it("clears saved SMTP credentials when changing to TLS None", async () => {
    await render();
    const row = [...container.querySelectorAll("tbody tr")].find((item) =>
      item.textContent?.includes("Mail relay"),
    )!;
    await act(async () => {
      [...row.querySelectorAll("button")]
        .find((button) => button.textContent === "Edit")!
        .click();
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      const tls = container.querySelector<HTMLSelectElement>(
        'select[name="tls_mode"]',
      )!;
      tls.value = "none";
      tls.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(
      container.querySelector('input[name="clear_username"]'),
    ).toBeTruthy();
    await act(async () => {
      container.querySelector<HTMLInputElement>(
        'input[name="clear_username"]',
      )!.checked = true;
      container.querySelector<HTMLInputElement>(
        'input[name="clear_password"]',
      )!.checked = true;
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await new Promise((r) => setTimeout(r, 0));
    });
    const patch = requests.find(
      (request) => request.method === "PATCH" && request.path.endsWith("/smtp"),
    );
    const body = JSON.parse(patch!.body);
    expect(body.config.username).toBeNull();
    expect(body.secrets.password).toBeNull();
  });
  it("shows test result category and sanitized message", async () => {
    await render();
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((b) => b.textContent === "Test")!
        .click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.textContent).toContain(
      "Test send: timeout · Timed out safely",
    );
  });
  it("shows auth secret fields only for the selected authentication type", async () => {
    await render();
    await act(async () => {
      container.querySelector("button")!.click();
    });
    const field = (name: string) =>
      container.querySelector(`input[name="${name}"]`);
    const auth = container.querySelector<HTMLSelectElement>("#auth")!;
    const choose = async (value: string) =>
      act(async () => {
        auth.value = value;
        auth.dispatchEvent(new Event("change", { bubbles: true }));
      });
    expect(field("token")).toBeNull();
    expect(field("header_name")).toBeNull();
    expect(field("header_value")).toBeNull();
    await choose("bearer");
    expect(field("token")).not.toBeNull();
    expect(field("header_name")).toBeNull();
    await choose("header");
    expect(field("token")).toBeNull();
    expect(field("header_name")).not.toBeNull();
    expect(field("header_value")).not.toBeNull();
    expect(
      container.querySelector('textarea[name="custom_headers"]'),
    ).not.toBeNull();
  });
  it("names the configured destination list apart from the page", async () => {
    await render();
    expect(
      container.querySelector(".destination-list")?.getAttribute("aria-label"),
    ).toBe("Configured destinations");
  });
  it("keeps untouched saved custom headers out of edits and supports clearing", async () => {
    await render();
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Edit")!
        .click();
      await new Promise((r) => setTimeout(r, 0));
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[name="custom_headers"]',
    )!;
    expect(
      container.querySelector(
        'input[name="clear_custom_header"][value="X-Token"]',
      ),
    ).toBeTruthy();
    await act(async () => {
      textarea.value = "X-New: replacement";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await new Promise((r) => setTimeout(r, 0));
    });
    const patch = requests.find(
      (request) => request.method === "PATCH" && request.path.endsWith("/hook"),
    );
    expect(JSON.parse(patch!.body).config.custom_headers).toEqual({
      "X-New": "replacement",
    });
  });
});
