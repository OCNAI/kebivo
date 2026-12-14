export interface FeedbackOptions {
  tags?: string[];
  previous_answer?: string;
  context?: string;
  agent_id?: string;
  conversation_id?: string;
  source_event_id?: string;
  user_reference?: string;
  metadata?: Record<string, unknown>;
  idempotency_key?: string;
}

export interface CorrectionOptions extends FeedbackOptions {
  source_reference?: string;
}

export interface AcceptedFeedback {
  event_id: string;
  status: string;
  processing_status: string;
}

export type GapStatus = "open" | "in_progress" | "resolved" | "dismissed";

export interface ListGapsOptions {
  status?: GapStatus | GapStatus[];
  sort?: "occurrences" | "last_seen";
  limit?: number;
  cursor?: string;
}

export interface OpenGap {
  id: string;
  question: string;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
  tags: string[];
  status: GapStatus;
  /** When a report reopened this resolved group, until its status is changed; null otherwise. Older Kebivo versions leave it out. */
  reopened_at?: string | null;
}

export interface GapPage {
  items: OpenGap[];
  next_cursor: string | null;
}

export class KebivoError extends Error {}
export class KebivoHTTPError extends KebivoError {
  readonly status_code: number;
  readonly code: string | null;
  readonly details: unknown;
  readonly request_id: string | null;
}
export class KebivoConnectionError extends KebivoError {}

export class Kebivo {
  constructor(url: string, token: string, options?: { timeout?: number });
  report_gap(question: string, options?: FeedbackOptions): Promise<AcceptedFeedback>;
  submit_correction(question: string, correction: string, options?: CorrectionOptions): Promise<AcceptedFeedback>;
  list_open_gaps(options?: ListGapsOptions): Promise<GapPage>;
}
