import { describe, expect, it } from 'vitest';
import { mcpConfig, restSnippets, sampleBody, TOKEN_PLACEHOLDER } from './integrationSnippets';

describe('integration snippets', () => {
  it('reads the token from the environment in every REST snippet', () => {
    const snippets = restSnippets('http://127.0.0.1:8000', 'knowledge_gap');
    expect(snippets.cURL).toContain('Bearer $KEBIVO_TOKEN');
    expect(snippets.Python).toContain('os.environ["KEBIVO_TOKEN"]');
    // A template literal, so Node substitutes the token instead of sending the text.
    expect(snippets.TypeScript).toContain('`Bearer ${process.env.KEBIVO_TOKEN}`');
  });

  it('uses the placeholder, never a token, in the MCP configuration', () => {
    const config = JSON.parse(mcpConfig('http://127.0.0.1:8000'));
    expect(config.mcpServers.kebivo.headers.Authorization).toBe(`Bearer ${TOKEN_PLACEHOLDER}`);
  });

  it('includes optional fix context and the shipping example in REST snippets', () => {
    const body = sampleBody('knowledge_gap');
    expect(body).toMatchObject({ question: 'Do you ship to Mexico?', tags: ['shipping'], previous_answer: expect.any(String), context: expect.any(String), conversation_id: expect.any(String), metadata: { retrieval_top_score: 0.41 } });
  });

  it('sends a thumbs-down as a knowledge gap with the rated answer, as in the reporting guide', () => {
    expect(sampleBody('thumbs_down')).toEqual({ event_type: 'knowledge_gap', question: 'Do you ship to Mexico?', previous_answer: expect.any(String), conversation_id: expect.any(String), tags: ['thumbs-down'] });
    expect(JSON.parse(restSnippets('http://127.0.0.1:8000', 'thumbs_down').JSON).tags).toEqual(['thumbs-down']);
  });
});
