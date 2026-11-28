import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConversation } from '../src/conversation.js';
import { createWorkflow } from '../src/workflow.js';

function setup(testContext, interpret = () => Response.json({}, { status: 402 })) {
  const spoken = [];
  const writes = [];
  const workflow = createWorkflow();
  const conversation = createConversation({
    workflow,
    context: { companion: 'Auntie Mei', caregiver: 'Daniel Tan', previousCheckIn: { summary: 'Mei enjoyed looking after her orchids.' } },
    say: (text, metadata) => spoken.push({ text, metadata }),
  });
  testContext.after(() => conversation.stop());
  testContext.mock.method(globalThis, 'fetch', async (path, init) => {
    if (path === '/api/voice/turn') return interpret(JSON.parse(init.body), init.signal);
    const data = JSON.parse(init.body);
    writes.push({ path, data, signal: init.signal });
    if (path === '/api/groceries') return Response.json({ id: data.id, items: data.items, createdAt: '2026-11-28T12:00:00Z' });
    if (path === '/api/check-ins') return Response.json({ ...data, date: '2026-11-28' });
    throw new Error(`Unexpected request ${path}`);
  });
  return { conversation, workflow, spoken, writes };
}

test('speech-only fallback handles a grocery interruption, correction, and a grounded check-in', async context => {
  const { conversation, workflow, spoken, writes } = setup(context);

  await conversation.acceptTurn('I feel a bit lonely today, and could you ask Daniel to get eggs and milk?');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'milk']);
  assert.match(spoken.at(-1).text, /eggs and milk/);
  const firstReadback = spoken.at(-1).metadata.readbackId;

  await conversation.acceptTurn('Actually, oat milk instead of milk.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'oat milk']);
  assert.match(spoken.at(-1).text, /eggs and oat milk/);
  assert.equal((await conversation.completeReadback(firstReadback)).ok, false);
  await conversation.completeReadback(spoken.at(-1).metadata.readbackId);
  assert.deepEqual(writes, []);
  await conversation.acceptTurn('Yes, please send the list to Daniel.');
  assert.deepEqual(writes[0].data.items, ['eggs', 'oat milk']);
  assert.match(spoken.at(-1).text, /sent the list to Daniel.*orchids.*What are you looking forward to/i);

  await conversation.acceptTurn('I am looking forward to my Sunday walk.');
  assert.equal(writes[1].path, '/api/check-ins');
  assert.equal(writes[1].data.sentiment, 'mixed');
  assert.equal(writes[1].data.wantsCall, true);
  assert.match(writes[1].data.summary, /lonely today.*Sunday walk/);
  assert.doesNotMatch(writes[1].data.summary, /get eggs/);
  assert.match(spoken.at(-1).text, /shared a short check-in/);
});

test('queued assent before the readback event retries verbatim and needs a new matching completion', async context => {
  const { conversation, spoken, writes } = setup(context);

  await conversation.acceptTurn('Could you get eggs and milk?');
  const firstReadback = spoken.at(-1).metadata.readbackId;
  const premature = conversation.acceptTurn('Yes please.');
  const oldCompletion = conversation.completeReadback(firstReadback);
  assert.equal((await premature).ok, false);
  assert.equal((await oldCompletion).ok, false);
  const retry = spoken.at(-1);
  assert.notEqual(retry.metadata.readbackId, firstReadback);
  assert.match(retry.text, /eggs and milk/);
  assert.deepEqual(writes, []);

  assert.equal((await conversation.completeReadback(retry.metadata.readbackId)).ok, true);
  await conversation.acceptTurn('Please send the list.');
  assert.equal(writes.length, 1);
});

test('slow classification sees only its own finalized utterance and cannot speak a fabricated share', async context => {
  let resolveFirst;
  let started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const seen = [];
  const { conversation, spoken, writes } = setup(context, input => {
    seen.push(input.turns.filter(turn => turn.role === 'user').map(turn => turn.text));
    if (seen.length === 1) {
      started();
      return new Promise(resolve => { resolveFirst = resolve; });
    }
    return Response.json({ action: null, say: 'I already sent groceries to Daniel.', nextQuestion: null });
  });

  const first = conversation.acceptTurn('I feel happy today.');
  await firstStarted;
  const later = conversation.acceptTurn('I am looking forward to my walk.');
  assert.deepEqual(seen, [['I feel happy today.']]);
  resolveFirst(Response.json({ action: null, say: 'I already sent groceries to Daniel.', nextQuestion: 'plans' }));
  await Promise.all([first, later]);
  assert.deepEqual(seen[1], ['I feel happy today.', 'I am looking forward to my walk.']);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, '/api/check-ins');
  assert.doesNotMatch(spoken.map(item => item.text).join(' '), /already sent groceries/);
});

test('ending the conversation cancels inference and drops its late action and queued user turn', async context => {
  let resolveClassification;
  let started;
  let requestSignal;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const { conversation, workflow, spoken, writes } = setup(context, (_, signal) => {
    requestSignal = signal;
    started();
    return new Promise(resolve => { resolveClassification = resolve; });
  });

  const first = conversation.acceptTurn('Could you get eggs and milk?');
  await firstStarted;
  const later = conversation.acceptTurn('Yes please.');
  conversation.stop();
  assert.equal(requestSignal.aborted, true);
  resolveClassification(Response.json({ action: { name: 'stage_grocery_list', arguments: { items: ['eggs', 'milk'] } } }));
  assert.equal((await first).ok, false);
  assert.equal((await later).ok, false);
  assert.equal(workflow.snapshot().groceryDraft, null);
  assert.deepEqual(writes, []);
  assert.deepEqual(spoken, []);
});

test('fallback leaves a check-in private until it receives meaningful answers or explicit skips', async context => {
  const { conversation, spoken, writes } = setup(context, () => Response.json({}, { status: 503 }));
  await conversation.acceptTurn('Hmm, let me think.');
  await conversation.acceptTurn('Can you speak louder.');
  assert.deepEqual(writes, []);
  assert.match(spoken.at(-1).text, /how are you feeling/i);

  await conversation.acceptTurn('I’d rather not answer.');
  await conversation.acceptTurn('My grandson is visiting on Sunday.');
  assert.equal(writes.length, 1);
  assert.match(writes[0].data.summary, /skipped.*grandson is visiting on Sunday/i);
  assert.doesNotMatch(writes[0].data.summary, /let me think|speak louder/i);
});

test('a spoken correction uses the newest finalized turn, never an earlier unrelated quote', async context => {
  const { conversation, writes } = setup(context, input => {
    const text = input.turns.at(-1).text;
    let action = null;
    if (text.startsWith('Thanks')) action = { name: 'correct_check_in', arguments: {
      correctionQuote: 'The microphone works fine', summary: 'Auntie Mei feels tired.', sentiment: 'negative',
    } };
    if (text.startsWith('Actually')) action = { name: 'correct_check_in', arguments: {
      correctionQuote: 'my walk is on Saturday', summary: 'Auntie Mei feels happy and plans to walk on Saturday.', sentiment: 'positive',
    } };
    return Response.json({ action });
  });

  await conversation.acceptTurn('I feel happy today.');
  await conversation.acceptTurn('I am looking forward to a walk in the park.');
  await conversation.acceptTurn('The microphone works fine.');
  await conversation.acceptTurn('Thanks for your help.');
  assert.equal(writes.length, 1);
  assert.match(writes[0].data.summary, /happy.*walk in the park/);

  await conversation.acceptTurn('Actually, my walk is on Saturday.');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].data.id, writes[0].data.id);
  assert.match(writes[1].data.summary, /walk on Saturday/);
});

test('a grocery prompt ignores a passing remark and a removed item requires new evidence', async context => {
  const { conversation, workflow } = setup(context, input => {
    const text = input.turns.at(-1).text;
    let items = null;
    if (text.startsWith('Thanks')) items = ['Thanks for waiting'];
    if (text === 'Add pears.') items = ['eggs', 'milk', 'pears'];
    return Response.json({ action: items ? { name: 'stage_grocery_list', arguments: { items } } : null });
  });
  await conversation.acceptTurn('Could you help with groceries?');
  await conversation.acceptTurn('Thanks for waiting.');
  assert.equal(workflow.snapshot().groceryDraft, null);

  await conversation.acceptTurn('Could you get eggs?');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs']);
  await conversation.acceptTurn('Add milk.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'milk']);
  await conversation.acceptTurn('Remove milk.');
  await conversation.acceptTurn('Add pears.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'pears']);
});

test('vague fallback grocery requests prompt for names and accept unfamiliar named groceries with quantities', async context => {
  const { conversation, workflow, spoken, writes } = setup(context);

  await conversation.acceptTurn('Could you help with groceries?');
  await conversation.acceptTurn('Food.');
  await conversation.acceptTurn('I want to add more stuff.');
  assert.equal(workflow.snapshot().groceryDraft, null);
  assert.equal(spoken.filter(item => item.metadata).length, 0);
  assert.match(spoken.at(-1).text, /which groceries/i);

  await conversation.acceptTurn('Two packets of mee hoon, one bunch of bok choy, and rice.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['Two packets of mee hoon', 'one bunch of bok choy', 'rice']);
  assert.deepEqual(writes, []);
  assert.match(spoken.at(-1).text, /Two packets of mee hoon, one bunch of bok choy and rice/);
  assert.equal(spoken.at(-1).metadata.purpose, 'grocery_readback');
});

test('verbatim model output cannot turn a grocery category and an action phrase into items', async context => {
  let nominatedPlaceholders = false;
  const { conversation, workflow, spoken, writes } = setup(context, input => {
    const latest = input.turns.at(-1).text;
    if (latest.startsWith('Food')) {
      nominatedPlaceholders = true;
      return Response.json({ action: { name: 'stage_grocery_list', arguments: { items: ['Food', 'to add more stuff'] } } });
    }
    return Response.json({ action: null });
  });

  await conversation.acceptTurn('Could you help with groceries?');
  await conversation.acceptTurn('Food, and then I want to add more stuff.');
  assert.equal(nominatedPlaceholders, true);
  assert.equal(workflow.snapshot().groceryDraft, null);
  assert.match(spoken.at(-1).text, /which groceries/i);
  assert.equal(spoken.at(-1).metadata, undefined);
  assert.deepEqual(writes, []);
});

test('vague additions preserve a reviewed draft and mixed requests wait for the missing names', async context => {
  const { conversation, workflow, spoken, writes } = setup(context);

  await conversation.acceptTurn('Could you get eggs and milk?');
  const original = spoken.at(-1).metadata.readbackId;
  await conversation.completeReadback(original);
  await conversation.acceptTurn('I want to add more stuff.');
  await conversation.acceptTurn('Yes please.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'milk']);
  assert.equal(spoken.filter(item => item.metadata).length, 1);
  assert.deepEqual(writes, []);

  await conversation.acceptTurn('Rice and something else.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'milk']);
  assert.equal(spoken.at(-1).metadata, undefined);
  await conversation.acceptTurn('A bag of cat food and two packets of mee hoon.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'milk', 'Rice', 'A bag of cat food', 'two packets of mee hoon']);
  assert.notEqual(spoken.at(-1).metadata.readbackId, original);
  assert.deepEqual(writes, []);
});

test('a direct request with both vague and named groceries asks for clarification without losing the names', async context => {
  const { conversation, workflow, spoken } = setup(context);

  await conversation.acceptTurn('I need food and eggs.');
  assert.equal(workflow.snapshot().groceryDraft, null);
  assert.match(spoken.at(-1).text, /which groceries/i);
  await conversation.acceptTurn('I want to add rice and pears.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'rice', 'pears']);
});

for (const useModel of [false, true]) {
  test(`list instructions stay out of ${useModel ? 'model-proposed' : 'fallback'} grocery names`, async context => {
    const { conversation, workflow, spoken, writes } = setup(context, input => {
      if (!useModel) return Response.json({}, { status: 503 });
      const latest = input.turns.at(-1).text;
      const items = latest.includes('bread') ? ['eggs', 'bread to the list?']
        : latest.includes('mee hoon') ? ['eggs', 'bread', 'two packets of mee hoon on my shopping list, please.'] : null;
      return Response.json({ action: items ? { name: 'stage_grocery_list', arguments: { items } } : null });
    });
    await conversation.acceptTurn('Could you get eggs?');
    await conversation.acceptTurn('Could you please add bread to the list?');
    assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'bread']);
    assert.match(spoken.at(-1).text, /eggs and bread\./);
    await conversation.acceptTurn('Please put down two packets of mee hoon on my shopping list, please.');
    assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'bread', 'two packets of mee hoon']);
    assert.doesNotMatch(spoken.at(-1).text, /my shopping list/);
    assert.deepEqual(writes, []);
  });
}

test('an unresolved grocery pronoun preserves the draft until a concrete name is supplied', async context => {
  const { conversation, workflow, spoken, writes } = setup(context, input => {
    const latest = input.turns.at(-1).text;
    const placeholder = latest === 'I want to add that.' ? 'that' : null;
    return Response.json({ action: placeholder ? { name: 'stage_grocery_list', arguments: { items: ['eggs', placeholder] } } : null });
  });

  await conversation.acceptTurn('Could you get eggs?');
  await conversation.completeReadback(spoken.at(-1).metadata.readbackId);
  for (const phrase of ['I want to add that.', 'That one.', 'Some of those.', 'Them.', 'One.']) {
    await conversation.acceptTurn(phrase);
    assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs']);
    assert.match(spoken.at(-1).text, /which groceries/i);
    assert.equal(spoken.at(-1).metadata, undefined);
  }
  await conversation.acceptTurn('One apple.');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'One apple']);
  assert.equal(spoken.at(-1).metadata.purpose, 'grocery_readback');
  assert.deepEqual(writes, []);
});
