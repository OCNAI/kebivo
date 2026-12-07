// Checks the no-sources trigger in rest.ts with a scripted model, no API key or
// Kebivo needed. Run: npm test
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { simulateReadableStream, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { chat } from './rest.ts';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

// Step 1 says "Let me check." and calls the calculator and searchDocs; step 2 answers.
function scriptedModel(searchQuery: string) {
  let step = 0;
  const steps = [
    [
      { type: 'text-start', id: 't0' },
      { type: 'text-delta', id: 't0', delta: 'Let me check. ' },
      { type: 'text-end', id: 't0' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'calculator', input: '{"expression":"6*7"}' },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'searchDocs', input: JSON.stringify({ query: searchQuery }) },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ],
    [
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'Here is my answer.' },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
    ],
  ];
  return new MockLanguageModelV4({
    doStream: async () => ({ stream: simulateReadableStream({ chunks: steps[step++] as never[] }) }),
  });
}

const calculator = tool({
  description: 'Evaluate arithmetic.',
  inputSchema: z.object({ expression: z.string() }),
  execute: async () => 42,
});

const realFetch = globalThis.fetch;
let sent: { tags: string[]; previous_answer?: string }[] = [];
beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return new Response(null, { status: 202 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('reports when searchDocs finds nothing, even if another tool returned output', async () => {
  const result = await chat('How do I reset my corporate VPN?', 'c-1', 'm-1', {
    languageModel: scriptedModel('corporate VPN reset'),
    otherTools: { calculator },
  });
  assert.equal(result.reported, 202);
  assert.deepEqual(sent.map(report => report.tags), [['no-sources']]);
  // The report keeps the text of every step, not just the last one.
  assert.equal(sent[0].previous_answer, 'Let me check. Here is my answer.');
});

test('does not report when searchDocs found a note', async () => {
  const result = await chat('What is the hotel limit?', 'c-2', 'm-2', {
    languageModel: scriptedModel('hotel reimbursement'),
    otherTools: { calculator },
  });
  assert.equal(result.reported, null);
  assert.deepEqual(sent, []);
});
