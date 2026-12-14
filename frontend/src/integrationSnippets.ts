// Integration snippets shown on the project page. This module has no imports
// and only erasable type syntax so the acceptance suite can load it with
// `node` and execute every snippet against a running server.
export type FeedbackKind = 'knowledge_gap' | 'knowledge_correction';

export const SAMPLE_QUESTION = 'Do you ship to Mexico?';
export const TOKEN_PLACEHOLDER = '<PROJECT_TOKEN>';

// `thumbs_down` is a knowledge gap carrying the rated answer, as in
// docs/report-from-your-app.md#report-a-thumbs-down.
export type SnippetKind = FeedbackKind | 'thumbs_down';

export function sampleBody(kind: SnippetKind): Record<string, unknown> {
  if (kind === 'thumbs_down') {
    return {
      event_type: 'knowledge_gap',
      question: SAMPLE_QUESTION,
      previous_answer: 'We ship to the United States and Canada only.',
      conversation_id: 'order-support-001',
      tags: ['thumbs-down'],
    };
  }
  return {
    event_type: kind,
    question: SAMPLE_QUESTION,
    tags: ['shipping'],
    previous_answer: 'We currently ship to the United States and Canada.',
    context: 'The customer is asking about international shipping availability.',
    conversation_id: 'order-support-001',
    metadata: { retrieval_top_score: 0.41 },
    ...(kind === 'knowledge_correction'
      ? { correction: 'We ship to Mexico from December.', source_reference: 'https://example.org/shipping' }
      : {}),
  };
}

export function restSnippets(origin: string, kind: SnippetKind): Record<'JSON' | 'cURL' | 'Python' | 'TypeScript', string> {
  const endpoint = `${origin}/api/v1/feedback`;
  const body = JSON.stringify(sampleBody(kind));
  return {
    JSON: JSON.stringify(sampleBody(kind), null, 2),
    cURL: `curl -i ${endpoint} \\
  -H "Authorization: Bearer $KEBIVO_TOKEN" \\
  -H 'Content-Type: application/json' \\
  --data '${JSON.stringify(sampleBody(kind), null, 2)}'`,
    Python: `import json, os, urllib.request

url = os.environ.get("KEBIVO_URL", "${origin}").rstrip("/") + "/api/v1/feedback"
body = ${body}
request = urllib.request.Request(url, json.dumps(body).encode(), headers={
    "Authorization": "Bearer " + os.environ["KEBIVO_TOKEN"],
    "Content-Type": "application/json",
})
with urllib.request.urlopen(request) as response:
    print(response.status, response.read().decode())`,
    TypeScript: `const response = await fetch("${endpoint}", {
  method: "POST",
  headers: {
    "Authorization": \`Bearer \${process.env.KEBIVO_TOKEN}\`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(${body}),
});
console.log(response.status, await response.json());`,
  };
}

export function mcpConfig(origin: string): string {
  return JSON.stringify(
    { mcpServers: { kebivo: { type: 'http', url: `${origin}/mcp`, headers: { Authorization: `Bearer ${TOKEN_PLACEHOLDER}` } } } },
    null,
    2,
  );
}

export function claudeCommand(origin: string): string {
  return `claude mcp add --transport http kebivo ${origin}/mcp --header "Authorization: Bearer ${TOKEN_PLACEHOLDER}"`;
}
