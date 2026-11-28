import assert from 'node:assert/strict';
import test from 'node:test';
import { startVoice } from '../src/voice.js';

class Channel extends EventTarget {
  readyState = 'connecting';
  sent = [];

  open() {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  close() {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }

  send(message) {
    const event = JSON.parse(message);
    this.sent.push(event);
    if (event.type === 'session.update') queueMicrotask(() => this.receive({ type: 'session.updated' }));
  }

  receive(event) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  }
}

function replaceGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

async function connect(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let session;
  t.after(() => session?.stop());
  const track = Object.assign(new EventTarget(), { enabled: true, stop() { this.stopped = true; } });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const states = [];
  const captions = [];
  const readbacks = [];
  const warnings = [];
  const failures = [];
  const channel = new Channel();
  class Peer extends EventTarget {
    iceGatheringState = 'complete';
    createDataChannel() { return channel; }
    addTrack() { assert.equal(track.enabled, false); }
    createOffer() { return { type: 'offer', sdp: 'offer' }; }
    setLocalDescription(offer) { this.localDescription = offer; }
    setRemoteDescription() { channel.open(); }
    close() { this.closed = true; }
  }

  replaceGlobal(t, 'window', Object.assign(new EventTarget(), { RTCPeerConnection: Peer }));
  replaceGlobal(t, 'RTCPeerConnection', Peer);
  replaceGlobal(t, 'navigator', { mediaDevices: { getUserMedia: async () => stream } });
  replaceGlobal(t, 'document', { body: { append() {} }, createElement: () => ({ pause() {}, remove() {} }) });
  t.mock.method(globalThis, 'fetch', async path => path === '/api/voice/session'
    ? Response.json({ token: 'ephemeral-test', iceServers: [] })
    : new Response('answer'));

  session = await startVoice({
    onState: state => states.push(state),
    onCaption: caption => captions.push(caption),
    onReadbackComplete: id => readbacks.push(id),
    onPlaybackError: warning => warnings.push(warning),
    onError: failure => failures.push(failure),
    ...options,
  });
  return { session, channel, track, states, captions, readbacks, warnings, failures };
}

function acceptSpeech(channel, responseId) {
  const { event_id: requestId } = channel.sent.at(-1);
  channel.receive({
    type: 'response.speak.acknowledged', request_event_id: requestId, response_id: responseId, accepted: true,
  });
  channel.receive({ type: 'response.content_part.added', response_id: responseId, part: { type: 'output_audio' } });
}

function finishSpeech(channel, id) {
  channel.receive({ type: 'response.done', response: { id, status: 'completed', usage: { tts: { audio_seconds: 0 } } } });
}

function speakThroughMic(channel, id, text) {
  channel.receive({ type: 'input_audio_buffer.speech_started', item_id: id });
  channel.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, delta: text });
  channel.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: text });
}

test('serializes outgoing speech through the matching synthesis completion and playback tail', async (t) => {
  const { session, channel, track, states, captions } = await connect(t, { greeting: 'Hello, Auntie Mei.' });
  assert.equal(channel.sent[0].session.audio.input.turn_detection.interrupt_response, false);
  assert.equal(track.enabled, false);
  assert.equal(states.at(-1), 'speaking');
  assert.equal(channel.sent.at(-1).text, 'Hello, Auntie Mei.');

  const first = session.say('First reply.');
  const second = session.say('Second reply.');
  assert.equal(channel.sent.filter(event => event.type === 'response.speak').length, 1);
  acceptSpeech(channel, 'greeting-response');
  speakThroughMic(channel, 'startup-echo', 'Hello, Auntie Mei.');
  assert.deepEqual(captions, []);
  finishSpeech(channel, 'unrelated-response');
  t.mock.timers.tick(400);
  assert.equal(track.enabled, false);

  finishSpeech(channel, 'greeting-response');
  t.mock.timers.tick(349);
  assert.equal(channel.sent.at(-1).text, 'Hello, Auntie Mei.');
  t.mock.timers.tick(1);
  assert.equal(track.enabled, true);
  assert.equal(channel.sent.at(-1).text, 'First reply.');
  acceptSpeech(channel, 'first-response');
  finishSpeech(channel, 'first-response');
  assert.equal(channel.sent.at(-1).text, 'First reply.');
  t.mock.timers.tick(350);
  assert.equal(await first, true);
  assert.equal(channel.sent.at(-1).text, 'Second reply.');
  acceptSpeech(channel, 'second-response');
  finishSpeech(channel, 'second-response');
  t.mock.timers.tick(350);
  assert.equal(await second, true);
  assert.equal(states.at(-1), 'listening');
});

test('keeps mic active for distinct speech but excludes readback echo and delays completion', async (t) => {
  const { session, channel, track, captions, readbacks } = await connect(t);
  const reply = session.say('I have one papaya and two pears. Would you like me to send this list?', {
    purpose: 'grocery_readback', readbackId: 'current-draft',
  });
  acceptSpeech(channel, 'readback-response');
  assert.equal(track.enabled, true);
  speakThroughMic(channel, 'echo', '1 papaya and 2 pears');
  speakThroughMic(channel, 'real-speech', 'Could you add rice as well, please?');
  assert.deepEqual(captions, [{ role: 'user', text: 'Could you add rice as well, please?', final: true }]);
  finishSpeech(channel, 'readback-response');
  assert.deepEqual(readbacks, []);
  t.mock.timers.tick(350);
  assert.equal(await reply, true);
  speakThroughMic(channel, 'echo-tail', 'Would you like me to send this list?');
  assert.deepEqual(readbacks, ['current-draft']);
  assert.equal(captions.length, 1);
});

test('a rejected utterance does not close the session or release a grocery readback', async (t) => {
  const { session, channel, track, warnings, failures, readbacks } = await connect(t);
  const bad = session.say('First reply.', { purpose: 'grocery_readback', readbackId: 'failed-draft' });
  const next = session.say('Next reply.');
  channel.receive({
    type: 'response.speak.acknowledged', request_event_id: channel.sent.at(-1).event_id, accepted: false,
  });
  assert.equal(await bad, false);
  assert.equal(channel.readyState, 'open');
  assert.equal(track.enabled, true);
  assert.equal(warnings.length, 1);
  assert.deepEqual(failures, []);
  assert.deepEqual(readbacks, []);
  assert.equal(channel.sent.at(-1).text, 'Next reply.');
  acceptSpeech(channel, 'next-response');
  finishSpeech(channel, 'next-response');
  t.mock.timers.tick(350);
  assert.equal(await next, true);
});

test('End releases the microphone and clears queued or buffering speech', async (t) => {
  const { session, channel, track, states, readbacks } = await connect(t);
  const reply = session.say('Readback.', { purpose: 'grocery_readback', readbackId: 'draft' });
  const queued = session.say('Should not be sent.');
  acceptSpeech(channel, 'readback-response');
  finishSpeech(channel, 'readback-response');
  session.stop();
  t.mock.timers.tick(1000);
  assert.equal(await reply, false);
  assert.equal(await queued, false);
  assert.equal(track.stopped, true);
  assert.equal(channel.readyState, 'closed');
  assert.equal(states.at(-1), 'idle');
  assert.deepEqual(readbacks, []);
  assert.equal(channel.sent.at(-1).text, 'Readback.');
});
