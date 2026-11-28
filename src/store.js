const demo = { companion: 'Auntie Mei', caregiver: 'Daniel Tan' };
const sentiments = new Set(['positive', 'neutral', 'negative', 'mixed', 'unclear']);
const dateInSingapore = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Singapore',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const checkInFields = 'id, check_in_date AS date, summary, sentiment, suggestion, updated_at AS updatedAt';

function sampleCheckIn(yesterday) {
  return {
    id: `fictional-${yesterday}`,
    summary: 'Auntie Mei enjoyed tending to her orchids and was looking forward to hearing from Daniel.',
    sentiment: 'positive',
    suggestion: null,
    date: yesterday,
    updatedAt: `${yesterday}T04:00:00.000Z`,
  };
}

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function grocery(row) {
  return { id: row.id, items: JSON.parse(row.items), createdAt: row.createdAt };
}

function validId(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

async function saveGroceries(db, data, timestamp) {
  if (!Array.isArray(data.items) || data.items.length < 1 || data.items.length > 20) {
    return reply({ error: 'A list must have between 1 and 20 items.' }, 400);
  }
  const items = data.items.map(item => typeof item === 'string' ? item.trim() : '');
  if (items.some(item => !item || item.length > 90)) {
    return reply({ error: 'Each grocery item must have a short name.' }, 400);
  }

  await db.prepare('INSERT OR IGNORE INTO grocery_requests (id, items, created_at) VALUES (?, ?, ?)')
    .bind(data.id, JSON.stringify(items), timestamp).run();
  const row = await db.prepare('SELECT id, items, created_at AS createdAt FROM grocery_requests WHERE id = ?')
    .bind(data.id).first();
  return reply(grocery(row));
}

async function saveCheckIn(db, data, timestamp, today, isCorrection) {
  const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
  if (!summary || summary.length > 280 || !sentiments.has(data.sentiment) || typeof data.wantsCall !== 'boolean') {
    return reply({ error: 'A brief summary and supported sentiment are required.' }, 400);
  }
  const suggestion = data.wantsCall ? 'A short call from Daniel might be welcome.' : null;

  if (isCorrection) {
    const row = await db.prepare(`UPDATE check_ins SET summary = ?, sentiment = ?, suggestion = ?, updated_at = ?
      WHERE id = ? RETURNING ${checkInFields}`)
      .bind(summary, data.sentiment, suggestion, timestamp, data.id).first();
    return row ? reply(row) : reply({ error: 'This check-in is unavailable.' }, 404);
  }

  await db.prepare(`INSERT OR IGNORE INTO check_ins (id, check_in_date, sentiment, summary, suggestion, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(data.id, today, data.sentiment, summary, suggestion, timestamp).run();
  return reply(await db.prepare(`SELECT ${checkInFields} FROM check_ins WHERE id = ?`).bind(data.id).first());
}

async function readStore(path, db, today, yesterday) {
  if (path === '/api/context') {
    const previousCheckIn = await db.prepare(`SELECT ${checkInFields} FROM check_ins WHERE check_in_date = ?
      ORDER BY updated_at DESC LIMIT 1`).bind(yesterday).first();
    return reply({ ...demo, previousCheckIn: previousCheckIn ?? sampleCheckIn(yesterday) });
  }

  const [checkIns, groceries] = await db.batch([
    db.prepare(`SELECT ${checkInFields} FROM check_ins WHERE check_in_date >= ?
      ORDER BY check_in_date DESC, updated_at DESC LIMIT 30`).bind(yesterday),
    db.prepare('SELECT id, items, created_at AS createdAt FROM grocery_requests ORDER BY created_at DESC LIMIT 30'),
  ]);
  const history = checkIns.results;
  if (!history.some(entry => entry.date === yesterday)) history.push(sampleCheckIn(yesterday));
  return reply({
    ...demo,
    today,
    checkIns: history,
    groceries: groceries.results.map(grocery),
  });
}

export async function handleStore(request, env) {
  const url = new URL(request.url);
  const { pathname: path } = url;
  const isRead = path === '/api/context' || path === '/api/caregiver';
  const isGroceries = path === '/api/groceries';
  const isCheckIn = path === '/api/check-ins';
  if (!isRead && !isGroceries && !isCheckIn) return reply({ error: 'This page is unavailable.' }, 404);

  let data;
  const isCorrection = request.method === 'PATCH';
  if (isRead) {
    if (request.method !== 'GET') return reply({ error: 'This method is unavailable.' }, 405);
  } else {
    if (request.method !== 'POST' && !(isCheckIn && isCorrection)) {
      return reply({ error: 'This method is unavailable.' }, 405);
    }
    const origin = request.headers.get('Origin');
    if (request.headers.get('Sec-Fetch-Site') === 'cross-site' || (origin && origin !== url.origin)) {
      return reply({ error: 'Please send this update from Daylight.' }, 403);
    }
    if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') {
      return reply({ error: 'This update must be JSON.' }, 415);
    }
    try {
      const body = await request.text();
      if (body.length > 8_192) return reply({ error: 'This update is too long.' }, 413);
      data = JSON.parse(body);
      if (!validId(data?.id)) return reply({ error: 'This update is missing its ID.' }, 400);
    } catch {
      return reply({ error: 'This update could not be read.' }, 400);
    }
  }

  const now = new Date();
  const today = dateInSingapore.format(now);
  const yesterday = dateInSingapore.format(now.getTime() - 86_400_000);
  try {
    if (isRead) return await readStore(path, env.DB, today, yesterday);
    if (isGroceries) return await saveGroceries(env.DB, data, now.toISOString());
    return await saveCheckIn(env.DB, data, now.toISOString(), today, isCorrection);
  } catch (error) {
    console.error('Daylight storage unavailable:', error?.name ?? 'Error');
    return reply({ error: 'Daylight could not reach the shared view. Please try again.' }, 503);
  }
}
