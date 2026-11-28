import assets from 'daylight:assets';
import { handleStore } from './store.js';
import { createVoiceSession } from './voice-server.js';
import { handleVoiceTurn } from './turn-server.js';

const pagePaths = new Set(['/', '/family', '/family/']);
const storePaths = new Set(['/api/caregiver', '/api/context', '/api/groceries', '/api/check-ins']);
const pageHeaders = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    "media-src 'self' blob:",
    "connect-src 'self' https://api.inworld.ai",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self' https://chatgpt.com https://*.chatgpt.com",
  ].join('; '),
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/voice/session') return createVoiceSession(request, env);
    if (pathname === '/api/voice/turn') return handleVoiceTurn(request, env);
    if (storePaths.has(pathname)) return handleStore(request, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const document = pagePaths.has(pathname);
    const asset = assets[document ? '/index.html' : pathname];
    if (!asset) return new Response('Page not found', { status: 404, headers: pageHeaders });
    const { body, type, binary } = asset;
    const contents = binary ? Uint8Array.from(atob(body), character => character.charCodeAt(0)) : body;
    return new Response(request.method === 'HEAD' ? null : contents, {
      headers: {
        ...pageHeaders,
        'Content-Type': type,
        'Cache-Control': document ? 'no-cache' : 'public, max-age=300',
      },
    });
  },
};
