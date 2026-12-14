import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GroupTable } from "./Inbox";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const group = (id: string, question: string, is_sample = false) => ({ id, project: { id: is_sample ? "sample" : "p1", name: is_sample ? "Sample support" : "Support", slug: id, is_sample }, event_type: "knowledge_gap", representative: { event_id: `e-${id}`, question_excerpt: question }, tags: [], status: "open", occurrence_count: 1, first_seen_at: "2026-11-01T00:00:00Z", last_seen_at: "2026-11-01T00:00:00Z", delivery_summary: { delivered: 0, in_progress: 0, failed: 0 }, resolved_at: null, reopened: null, resolution_note: null });

describe("possible duplicates", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });
  const badges = (id: string) => [...container.querySelectorAll(".group-table tbody tr")].find(row => row.querySelector(`a[href="/inbox/groups/${id}"]`))?.querySelector(".possible-duplicates")?.textContent ?? null;

  it("does not pair a real group with a sample group that asks the same question", () => {
    act(() => root.render(<GroupTable items={[group("real", "How do I reset my password?"), group("demo", "How do I reset my password?", true)]} />));
    expect(badges("real")).toBeNull();
    expect(badges("demo")).toBeNull();
  });

  it("still flags real duplicates and sample-only duplicates", () => {
    act(() => root.render(<GroupTable items={[group("r1", "Do you ship to Canada?"), group("r2", "do you ship to canada"), group("s1", "Refund policy?", true), group("s2", "Refund policy", true), group("s3", "Do you ship to Canada?", true)]} />));
    expect(badges("r1")).toBe("Possible duplicates (2)");
    expect(badges("r2")).toBe("Possible duplicates (2)");
    expect(badges("s1")).toBe("Possible duplicates (2)");
    expect(badges("s3")).toBeNull();
  });
});

describe("bot answer line", () => {
  let root: Root;
  let container: HTMLDivElement;
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });
  const lines = (selector: string, id: string) => [...container.querySelectorAll(selector)].find(row => row.querySelector(`a[href="/inbox/groups/${id}"]`))?.querySelector(".bot-answer") ?? null;

  it("shows what the bot said on answered rows only, in the table and the cards", () => {
    const answer = "The Aero jacket is water resistant. <b>not markup</b>";
    act(() => root.render(<GroupTable items={[{ ...group("down", "Is the Aero jacket waterproof?"), latest_answer_excerpt: answer }, group("gap", "Do you ship to Canada?")]} />));
    for (const selector of [".group-table tbody tr", ".group-card"]) {
      const line = lines(selector, "down");
      expect(line?.textContent).toBe(`Bot said: ${answer}`);
      expect(line?.querySelector("q")?.getAttribute("dir")).toBe("auto");
      expect(line?.querySelector("b")).toBeNull();
      expect(lines(selector, "gap")).toBeNull();
    }
  });
});
