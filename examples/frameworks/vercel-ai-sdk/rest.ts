// Report misses to Kebivo over REST from a Vercel AI SDK app. Your code decides
// what to report, so nothing depends on the model choosing to call a tool.
//
// Two triggers:
//   1. No sources: `onEnd` (named `onFinish` before AI SDK 7) sees no search
//      results in any step, so the answer had nothing to stand on.
//   2. Thumbs-down: the user rated an answer as bad.
//
// Usage (Node.js 22.18 or newer runs TypeScript directly):
//   npm install
//   export KEBIVO_URL=http://127.0.0.1:8000 KEBIVO_TOKEN=<project token>
//   OPENAI_API_KEY=sk-... node rest.ts "How do I reset my corporate VPN?"
//   node rest.ts --thumbs-down "What is the hotel limit?" "There is no limit."
//
//   # Any OpenAI-compatible server, for example Ollama:
//   OPENAI_BASE_URL=http://127.0.0.1:11434/v1 MODEL=qwen2.5:3b \
//     node rest.ts "How do I reset my corporate VPN?"

import { createHash, randomUUID } from 'node:crypto';
import { openai } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { isStepCount, streamText, tool } from 'ai';
import { z } from 'zod';

// --- Copy from here: the Kebivo report (server code only; the token is secret) ---

type Report = { question: string; previous_answer?: string; conversation_id?: string; tags: string[] };

// Sends one knowledge_gap report. Logs errors instead of throwing, so a Kebivo
// outage never breaks the chat reply. Returns the HTTP status, or null.
export async function reportToKebivo(report: Report, turnKey: string): Promise<number | null> {
  try {
    const url = (process.env.KEBIVO_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');
    const response = await fetch(`${url}/api/v1/feedback`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.KEBIVO_TOKEN}`,
        'Content-Type': 'application/json',
        // Same turn and trigger, same key: a retry never counts twice.
        'Idempotency-Key': createHash('sha256').update(turnKey).digest('hex'),
      },
      body: JSON.stringify({
        event_type: 'knowledge_gap',
        ...report,
        question: report.question.slice(0, 10_000),
        previous_answer: report.previous_answer?.slice(0, 10_000),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 202) console.error(`Kebivo report failed: ${response.status} ${await response.text()}`);
    return response.status;
  } catch (error) {
    console.error('Kebivo report failed:', error);
    return null;
  }
}

// Call this from the route that receives the 👎 click. Load question and answer
// from your own message store by message ID; do not trust text from the browser.
export function reportThumbsDown(turn: { question: string; answer: string; conversationId: string; messageId: string }) {
  return reportToKebivo(
    { question: turn.question, previous_answer: turn.answer, conversation_id: turn.conversationId, tags: ['thumbs-down'] },
    `thumbs-down:${turn.messageId}`,
  );
}

// --- End of copy ---

// Stand-in for your retrieval: two policy notes and keyword matching.
const NOTES = [
  'Hotel reimbursement is capped at $180 per night.',
  'Flights need manager approval before booking.',
];
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
const searchDocs = tool({
  description: 'Search the company policy notes. Always call this before answering.',
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }) => NOTES.filter(note => [...words(query)].some(word => words(note).has(word))),
});

function model() {
  const name = process.env.MODEL ?? 'gpt-5-mini';
  const baseURL = process.env.OPENAI_BASE_URL;
  if (!baseURL) return openai(name);
  return createOpenAICompatible({ name: 'openai-compatible', baseURL, apiKey: process.env.OPENAI_API_KEY })(name);
}

async function chat(question: string, conversationId: string, messageId: string) {
  // The AI SDK does not await onEnd, so this demo waits for the report itself.
  let reportDone!: (status: number | null) => void;
  const reported = new Promise<number | null>(resolve => (reportDone = resolve));
  const result = streamText({
    model: model(),
    system: 'Answer company policy questions only from searchDocs results. If they do not answer it, say so.',
    prompt: question,
    tools: { searchDocs },
    stopWhen: isStepCount(3),
    onEnd: async ({ steps, text }) => {
      const sources = steps.flatMap(step => step.toolResults).flatMap(result => result.output);
      if (sources.length > 0) return reportDone(null);
      reportDone(
        await reportToKebivo(
          { question, previous_answer: text, conversation_id: conversationId, tags: ['no-sources'] },
          `no-sources:${messageId}`,
        ),
      );
    },
  });
  // In a Next.js route handler, return result.toUIMessageStreamResponse() instead.
  return { answer: await result.text, reported: await reported };
}

if (!process.env.KEBIVO_TOKEN) {
  console.error('Set KEBIVO_TOKEN to a Kebivo project token');
  process.exit(2);
}
const [first, ...rest] = process.argv.slice(2);
const conversationId = `demo-${randomUUID()}`;
if (first === '--thumbs-down' && rest.length === 2) {
  const status = await reportThumbsDown({ question: rest[0], answer: rest[1], conversationId, messageId: randomUUID() });
  console.log(JSON.stringify({ trigger: 'thumbs-down', kebivo_status: status }));
} else if (first && rest.length === 0) {
  const { answer, reported } = await chat(first, conversationId, randomUUID());
  console.log(JSON.stringify({ trigger: 'no-sources', kebivo_status: reported, answer }));
} else {
  console.error('Give a question, or --thumbs-down "<question>" "<answer>"');
  process.exit(2);
}
