const INWORLD = 'https://api.inworld.ai';
const RATE_WINDOW_SECONDS = 60;
const RATE_LIMIT = 8;

function json(value, status = 200, headers = {}) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

async function allowAttempt(db, visitor) {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - RATE_WINDOW_SECONDS;
  const attempt = await db.prepare(`
    INSERT INTO voice_session_limits (visitor_id, window_start, attempts)
    VALUES (?1, ?2, 1)
    ON CONFLICT(visitor_id) DO UPDATE SET
      window_start = CASE WHEN window_start <= ?3 THEN ?2 ELSE window_start END,
      attempts = CASE WHEN window_start <= ?3 THEN 1 ELSE attempts + 1 END
    WHERE window_start <= ?3 OR attempts < ?4
    RETURNING attempts
  `).bind(visitor, now, cutoff, RATE_LIMIT).first();
  return Boolean(attempt);
}

async function fetchIceServers(authorization) {
  try {
    const response = await fetch(`${INWORLD}/v1/realtime/ice-servers`, {
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    if (response.ok) {
      const { ice_servers: servers } = await response.json();
      return Array.isArray(servers) ? servers : [];
    }
  } catch {
    // The browser may still connect without TURN when the ICE service is unavailable.
  }
  return [];
}

export async function createVoiceSession(request, env) {
  if (request.method !== 'POST') {
    return json({ error: 'Voice sessions must be started from the robot.' }, 405, { Allow: 'POST' });
  }

  const url = new URL(request.url);
  if (request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Open Daylight directly to start a voice conversation.' }, 403);
  }

  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const visitor = request.headers.get('oai-authenticated-user-id');
  if (!visitor && !isLocal) {
    return json({ error: 'Sign in to Daylight to start a voice conversation.' }, 401);
  }

  // Store the complete Base64 credential copied from the Inworld Portal as a Sites runtime secret.
  const credential = env.INWORLD_API_KEY?.trim();
  if (!credential) {
    return json({ error: 'Voice is unavailable right now. Tap the robot to try again.' }, 503);
  }

  try {
    if (visitor && !await allowAttempt(env.DB, visitor)) {
      return json({ error: 'Please wait a minute before starting another voice conversation.' }, 429, {
        'Retry-After': String(RATE_WINDOW_SECONDS),
      });
    }

    const authorization = `Basic ${credential}`;
    const [response, iceServers] = await Promise.all([
      fetch(`${INWORLD}/v1/sessionTokens/token:generate`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10000),
        // Workers reject redirect: 'error'; a manual redirect fails the response.ok check.
        redirect: 'manual',
      }),
      fetchIceServers(authorization),
    ]);

    if (response.ok) {
      const { token, expirationTime } = await response.json();
      if (typeof token === 'string' && token) return json({ token, expirationTime, iceServers });
    }
  } catch {
    // Do not return upstream diagnostics, credentials, or request contents to the browser.
  }

  return json({ error: 'Voice could not connect. Tap the robot to try again.' }, 502);
}
