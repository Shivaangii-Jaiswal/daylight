import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { handleStore } from '../src/store.js';
import { createWorkflow } from '../src/workflow.js';

const migration = readFileSync(new URL('../drizzle/0000_daylight.sql', import.meta.url), 'utf8');

function setup(context) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(migration);
  context.after(() => sqlite.close());

  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let parameters = [];
      return {
        bind(...values) { parameters = values; return this; },
        first() { return statement.get(...parameters) ?? null; },
        run() { return statement.run(...parameters); },
        results() { return { results: statement.all(...parameters) }; },
      };
    },
    batch(statements) { return statements.map(statement => statement.results()); },
  };

  let disconnectAfterWrite = false;
  context.mock.method(globalThis, 'fetch', async (path, init) => {
    const response = await handleStore(new Request(`https://daylight.example${path}`, init), { DB });
    if (disconnectAfterWrite && path === '/api/groceries') {
      disconnectAfterWrite = false;
      throw new Error('Connection interrupted');
    }
    return response;
  });

  return {
    workflow: createWorkflow(),
    caregiver: async () => (await fetch('/api/caregiver')).json(),
    disconnectAfterWrite() { disconnectAfterWrite = true; },
  };
}

test('a grocery interruption shares only the latest confirmed draft and resumes the check-in', async context => {
  const { workflow, caregiver } = setup(context);
  const greetingContext = await workflow.loadContext();
  assert.match(greetingContext.previousCheckIn.summary, /orchids/);
  assert.match(workflow.instructions(), /orchids/);

  workflow.observeUserUtterance('I feel a bit lonely today. Could you also ask Daniel to get eggs and milk?');
  const firstReadback = await workflow.handleTool('stage_grocery_list', { items: ['eggs', 'milk'] });
  assert.match(firstReadback.say, /eggs and milk/);
  assert.equal(workflow.markGroceryReadbackComplete(firstReadback.readbackId), true);
  assert.equal((await workflow.handleTool('confirm_grocery_list')).ok, false);
  assert.equal((await caregiver()).groceries.length, 0);

  workflow.observeUserUtterance('Yes, oat milk please.');
  assert.equal((await workflow.handleTool('confirm_grocery_list')).ok, false);
  const revisedReadback = await workflow.handleTool('stage_grocery_list', { items: ['eggs', 'oat milk', 'oat milk'] });
  assert.match(revisedReadback.say, /eggs and oat milk/);
  assert.equal(workflow.markGroceryReadbackComplete(revisedReadback.readbackId), true);
  assert.equal(workflow.snapshot().phase, 'groceries');
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['eggs', 'oat milk']);

  workflow.observeUserUtterance('Yes, please send the list to Daniel.');
  const confirmed = await workflow.handleTool('confirm_grocery_list');
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.resumeCheckIn, true);
  assert.equal(workflow.snapshot().phase, 'check-in');
  await workflow.handleTool('confirm_grocery_list');
  const sharedList = (await caregiver()).groceries;
  assert.equal(sharedList.length, 1);
  assert.deepEqual(sharedList[0].items, ['eggs', 'oat milk']);

  workflow.observeUserUtterance('I am looking forward to my Sunday walk.');
  const completed = await workflow.handleTool('complete_check_in', {
    feelingStatus: 'answered', feelingQuote: 'I feel a bit lonely today',
    plansStatus: 'answered', plansQuote: 'looking forward to my Sunday walk',
    summary: 'Auntie Mei felt a bit lonely and looks forward to her Sunday walk.', sentiment: 'mixed',
  });
  assert.equal(completed.ok, true);
  const report = await caregiver();
  assert.equal(report.checkIns.length, 2);
  assert.equal(report.checkIns[0].date, report.today);
  assert.equal(report.checkIns[0].sentiment, 'mixed');
  assert.match(report.checkIns[0].suggestion, /call from Daniel/);
  assert.notEqual(report.checkIns[1].date, report.today);
  assert.equal(Object.hasOwn(report.checkIns[0], 'feelingQuote'), false);
  assert.equal(Object.hasOwn(report.checkIns[0], 'transcript'), false);

  const incidentalEdit = await workflow.correctCheckIn('Auntie Mei felt a bit lonely and looks forward to taking a walk on Saturday.');
  assert.equal(incidentalEdit.ok, true);
  assert.equal((await caregiver()).checkIns[0].suggestion, report.checkIns[0].suggestion);

  const corrected = await workflow.correctCheckIn('Auntie Mei is happy and is looking forward to taking a walk on Saturday.');
  assert.equal(corrected.ok, true);
  const revisedReport = await caregiver();
  assert.equal(revisedReport.checkIns.length, 2);
  assert.equal(revisedReport.checkIns[0].id, report.checkIns[0].id);
  assert.equal(revisedReport.checkIns[0].sentiment, 'positive');
  assert.equal(revisedReport.checkIns[0].suggestion, null);
});

test('tap confirmation can retry a lost response without sharing the list twice', async context => {
  const { workflow, caregiver, disconnectAfterWrite } = setup(context);
  await workflow.handleTool('stage_grocery_list', { items: ['two pears'] });
  disconnectAfterWrite();
  assert.equal((await workflow.confirmGroceries()).ok, false);
  assert.deepEqual(workflow.snapshot().groceryDraft.items, ['two pears']);
  assert.equal((await workflow.confirmGroceries()).ok, true);
  assert.equal((await caregiver()).groceries.length, 1);
});

test('spoken confirmation follows completion of the matching readback and uses a new turn', async context => {
  const { workflow, caregiver } = setup(context);
  const obsolete = await workflow.handleTool('stage_grocery_list', { items: ['pears'] });
  const current = await workflow.handleTool('stage_grocery_list', { items: ['pears', 'oat milk'] });
  assert.equal(workflow.markGroceryReadbackComplete(obsolete.readbackId), false);
  workflow.observeUserUtterance('Yes please.');
  const interrupted = await workflow.handleTool('confirm_grocery_list');
  assert.equal(interrupted.ok, false);
  assert.notEqual(interrupted.readbackId, current.readbackId);
  assert.equal(interrupted.say, current.say);
  assert.equal((await caregiver()).groceries.length, 0);

  assert.equal(workflow.markGroceryReadbackComplete(current.readbackId), false);
  assert.equal(workflow.markGroceryReadbackComplete(interrupted.readbackId), true);
  assert.equal((await workflow.handleTool('confirm_grocery_list')).ok, false);
  workflow.observeUserUtterance('Please send the list.');
  assert.equal((await workflow.handleTool('confirm_grocery_list')).ok, true);
  assert.deepEqual((await caregiver()).groceries[0].items, ['pears', 'oat milk']);
});

test('a check-in requires supporting turns and both skipped questions produce an unclear result', async context => {
  const { workflow, caregiver } = setup(context);
  workflow.observeUserUtterance('Can we skip both questions today?');
  const fields = {
    feelingStatus: 'skipped', feelingQuote: 'skip both questions',
    plansStatus: 'skipped', plansQuote: 'skip both questions',
    summary: 'Unsupported model summary', sentiment: 'negative',
  };
  assert.equal((await workflow.handleTool('complete_check_in', { ...fields, feelingQuote: 'I am lonely' })).ok, false);
  assert.equal((await caregiver()).checkIns.length, 1);
  assert.equal((await workflow.handleTool('complete_check_in', fields)).ok, true);
  const entry = (await caregiver()).checkIns[0];
  assert.match(entry.summary, /preferred to skip/);
  assert.equal(entry.sentiment, 'unclear');
  assert.equal(entry.suggestion, null);
});

test('a quote clipped to lonely cannot produce a suggestion when the user denies loneliness', async context => {
  const { workflow, caregiver } = setup(context);
  workflow.observeUserUtterance('I am not lonely today.');
  workflow.observeUserUtterance('I am looking forward to visiting the library.');
  const result = await workflow.handleTool('complete_check_in', {
    feelingStatus: 'answered', feelingQuote: 'lonely', plansStatus: 'answered', plansQuote: 'visiting the library',
    summary: 'Auntie Mei says she is not lonely and is looking forward to visiting the library.', sentiment: 'positive',
  });
  assert.equal(result.ok, true);
  assert.equal((await caregiver()).checkIns[0].suggestion, null);
});

test('an explicit no-call preference overrides loneliness and survives incidental corrections', async context => {
  const { workflow, caregiver } = setup(context);
  workflow.observeUserUtterance("I feel lonely today, but please don't ask Daniel to call me.");
  workflow.observeUserUtterance('I am looking forward to visiting the library.');
  const result = await workflow.handleTool('complete_check_in', {
    feelingStatus: 'answered', feelingQuote: 'I feel lonely today', plansStatus: 'answered', plansQuote: 'visiting the library',
    summary: 'Auntie Mei feels lonely and is looking forward to visiting the library.', sentiment: 'mixed',
  });
  assert.equal(result.ok, true);
  assert.equal((await caregiver()).checkIns[0].suggestion, null);
  assert.equal((await workflow.correctCheckIn('Auntie Mei feels lonely and plans to visit the library on Friday.')).ok, true);
  assert.equal((await caregiver()).checkIns[0].suggestion, null);
});

test('saving an untouched typed summary preserves the published sentiment without writing', async context => {
  const { workflow, caregiver } = setup(context);
  const summary = 'Auntie Mei feels content and plans to tend her plants.';
  workflow.observeUserUtterance('I feel content today.');
  workflow.observeUserUtterance('I plan to tend my plants.');
  const shared = await workflow.handleTool('complete_check_in', {
    feelingStatus: 'answered', feelingQuote: 'I feel content today',
    plansStatus: 'answered', plansQuote: 'I plan to tend my plants',
    summary, sentiment: 'positive',
  });
  assert.equal(shared.ok, true);
  const before = (await caregiver()).checkIns[0];
  const fetchSpy = context.mock.method(globalThis, 'fetch');
  assert.deepEqual(await workflow.correctCheckIn(` ${summary} `), { ok: true, summary });
  assert.equal(fetchSpy.mock.callCount(), 0);
  assert.deepEqual((await caregiver()).checkIns[0], before);
  assert.equal(before.sentiment, 'positive');
});
