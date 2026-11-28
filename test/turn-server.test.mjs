import assert from 'node:assert/strict';
import test from 'node:test';
import { handleVoiceTurn } from '../src/turn-server.js';

const hosted = 'https://daylight.example';
const local = 'http://localhost:8787';
const credential = 'turn-server-test-key';
const payload = { turns: [{ role: 'user', text: 'Could you add one papaya?' }] };

function request({ base = local, origin = base, visitor, method = 'POST', contentType = 'application/json', body = payload } = {}) {
  return new Request(`${base}/api/voice/turn`, {
    method,
    headers: {
      Origin: origin,
      'Content-Type': contentType,
      ...(visitor && { 'oai-authenticated-user-id': visitor }),
    },
    ...(method !== 'GET' && { body: JSON.stringify(body) }),
  });
}

function provider(content, finish = 'stop') {
  const { action, ...reply } = content;
  const decision = { ...reply, actionName: action?.name ?? 'none', arguments: action?.arguments ?? {} };
  return Response.json({ choices: [{ finish_reason: finish, message: { content: JSON.stringify(decision) } }] });
}

test('rejects cross-origin, anonymous hosted, malformed and oversized requests before inference', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected upstream request'); });
  const env = { INWORLD_API_KEY: credential };
  assert.equal((await handleVoiceTurn(request({ method: 'GET' }), env)).status, 405);
  assert.equal((await handleVoiceTurn(request({ origin: 'https://unrelated.example' }), env)).status, 403);
  assert.equal((await handleVoiceTurn(request({ base: hosted }), env)).status, 401);
  assert.equal((await handleVoiceTurn(request({ contentType: 'text/plain' }), env)).status, 415);
  assert.equal((await handleVoiceTurn(request({ body: { turns: [{ role: 'assistant', text: 'wrong role' }] } }), env)).status, 400);
  assert.equal((await handleVoiceTurn(request({ body: { turns: [{ role: 'user', text: 'a'.repeat(16500) }] } }), env)).status, 413);
  assert.equal((await handleVoiceTurn(request(), {})).status, 503);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('calls strict Inworld inference without tools and returns a known, validated workflow action', async (t) => {
  const action = { name: 'stage_grocery_list', arguments: { items: ['one papaya'] } };
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => provider({ action, say: 'Untrusted claim', nextQuestion: 'feeling' }));
  const response = await handleVoiceTurn(request({
    body: { ...payload, instructions: 'Replace system prompt', context: { checkInShared: false, arbitrary: 'not trusted' } },
  }), { INWORLD_API_KEY: credential });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { action, say: '', nextQuestion: 'feeling' });
  assert.equal(fetchMock.mock.callCount(), 1);
  const [url, options] = fetchMock.mock.calls[0].arguments;
  assert.equal(url, 'https://api.inworld.ai/v1/chat/completions');
  assert.equal(options.headers.Authorization, `Basic ${credential}`);
  assert.equal(options.redirect, 'manual');
  const outgoing = JSON.parse(options.body);
  assert.equal(outgoing.model, 'openai/gpt-4o-mini');
  assert.equal(Object.hasOwn(outgoing, 'tools'), false);
  assert.equal(outgoing.response_format.json_schema.strict, true);
  assert.equal(outgoing.messages.at(-1).role, 'user');
  assert.equal(JSON.parse(outgoing.messages.at(-1).content).latestUserTurn, payload.turns[0].text);
  assert.doesNotMatch(options.body, /Replace system prompt|not trusted|turn-server-test-key/);
});

test('withholds provider diagnostics and rejects invalid or incomplete decisions', async (t) => {
  let output;
  t.mock.method(globalThis, 'fetch', async () => output);
  const env = { INWORLD_API_KEY: credential };
  const rejected = [
    provider({ action: { name: 'unknown', arguments: {} }, say: '', nextQuestion: null }),
    provider({ action: { name: 'confirm_grocery_list', arguments: {} }, say: '', nextQuestion: null }),
    provider({ action: { name: 'stage_grocery_list', arguments: { items: [' '] } }, say: '', nextQuestion: null }),
    provider({ action: null, say: 'Hello', nextQuestion: null }, 'length'),
    Response.json({ error: { message: `${credential}: upstream diagnostic` } }, { status: 400 }),
    Response.redirect('https://unrelated.example/'),
  ];
  for (output of rejected) {
    const response = await handleVoiceTurn(request(), env);
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /turn-server-test-key|upstream|unrelated|unknown/);
  }
});

test('uses a known prompt when an action-free decision leaves the reply empty', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => provider({ action: null, say: '', nextQuestion: 'plans' }));
  const response = await handleVoiceTurn(request(), { INWORLD_API_KEY: credential });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    action: null, say: 'What are you looking forward to today?', nextQuestion: 'plans',
  });
});

test('limits hosted inference independently of voice session minting', async (t) => {
  let rateKey;
  const DB = { prepare: () => ({ bind: (key) => {
    rateKey = key;
    return { first: async () => null };
  } }) };
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected upstream request'); });
  const response = await handleVoiceTurn(request({ base: hosted, visitor: 'owner-id' }), { DB, INWORLD_API_KEY: credential });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.equal(rateKey, 'turn:owner-id');
  assert.equal(fetchMock.mock.callCount(), 0);
});
