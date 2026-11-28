const INWORLD_CALLS_URL = 'https://api.inworld.ai/v1/realtime/calls';
const CONNECTION_ERROR = 'Voice could not connect. Tap the robot to try again.';
const PLAYBACK_ERROR = 'Daylight’s reply was interrupted. You can keep talking or say that again.';
const ECHO_TAIL_MS = 1500;
const numbers = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

function speechWords(text) {
  if (typeof text !== 'string') return [];
  return (text.toLowerCase().replace(/[’']/g, '').match(/[\p{L}\p{N}]+/gu) ?? [])
    .map(word => /^\d+$/.test(word) ? (numbers[Number(word)] ?? word) : word);
}

function matchesPlayback(transcript, playback) {
  const heard = speechWords(transcript);
  if (heard.length < 2) return false;
  return playback.words.some((_, start) => heard.every((word, index) => playback.words[start + index] === word));
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    if (signal.aborted) aborted();
  });
}

function waitForIce(peer, signal) {
  if (peer.iceGatheringState === 'complete') return;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      peer.removeEventListener('icegatheringstatechange', changed);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const changed = () => {
      if (peer.iceGatheringState === 'complete') finish();
    };
    const timer = setTimeout(finish, 3000);
    peer.addEventListener('icegatheringstatechange', changed);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

function microphoneError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
    return new Error('Microphone access is off. Allow it in your browser, then tap the robot to try again.');
  }
  if (error.name === 'NotFoundError' || error.name === 'NotReadableError') {
    return new Error('Daylight could not use your microphone. Check that one is connected, then try again.');
  }
  return error;
}

export async function startVoice({
  greeting, onState, onCaption, onReadbackComplete, onPlaybackError, onError, signal,
}) {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    throw new Error('This browser cannot start a voice conversation. Try a browser with microphone access.');
  }

  const lifetime = new AbortController();
  const captions = new Map();
  const finalizedUserItems = new Set();
  const echoCandidates = new Map();
  const speechQueue = [];
  let peer;
  let channel;
  let microphone;
  let audio;
  let ready = false;
  let connectionError;
  let state;
  let disconnectTimer;
  let activeSpeech;
  let recentSpeech;

  function setState(next) {
    if (next === state) return;
    state = next;
    onState?.(next);
  }

  function stop() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearTimeout(disconnectTimer);
    clearTimeout(activeSpeech?.timeout);
    clearTimeout(activeSpeech?.playbackTimer);
    activeSpeech?.resolve(false);
    activeSpeech = null;
    for (const utterance of speechQueue.splice(0)) utterance.resolve(false);
    microphone?.getTracks().forEach((track) => track.stop());
    channel?.close();
    peer?.close();
    if (audio) {
      audio.pause();
      audio.srcObject = null;
      audio.remove();
    }
    signal?.removeEventListener('abort', stop);
    window.removeEventListener('pagehide', stop);
    setState('idle');
  }

  function fail(error) {
    if (lifetime.signal.aborted) return;
    if (!ready) {
      connectionError = error;
      rejectReady(error);
      return;
    }
    stop();
    onError?.(error);
  }

  function send(event) {
    if (channel?.readyState !== 'open') return false;
    try {
      channel.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  function startNextSpeech() {
    if (activeSpeech || lifetime.signal.aborted || !speechQueue.length) return;
    const speech = speechQueue.shift();
    activeSpeech = speech;
    if (!send({
      type: 'response.speak', event_id: speech.requestId, text: speech.text,
      ...(speech.metadata ? { metadata: speech.metadata } : {}),
    })) {
      finishSpeech(false);
      return;
    }

    if (speech.greeting) setState('speaking');
    speech.timeout = setTimeout(() => {
      if (speech.responseId) send({ type: 'response.cancel', response_id: speech.responseId });
      finishSpeech(false);
    }, Math.max(15000, 5000 + speech.text.length * 120));
  }

  function say(text, metadata, greetingSpeech = false) {
    if (lifetime.signal.aborted || typeof text !== 'string' || !text.trim()) return Promise.resolve(false);
    return new Promise((resolve) => {
      speechQueue.push({
        text, metadata, greeting: greetingSpeech, resolve, requestId: `daylight_speech_${crypto.randomUUID()}`,
        words: speechWords(text),
      });
      startNextSpeech();
    });
  }

  function finishSpeech(completed) {
    const speech = activeSpeech;
    if (!speech) return;
    clearTimeout(speech.timeout);
    clearTimeout(speech.playbackTimer);
    activeSpeech = null;
    if (speech.startedAt !== undefined) recentSpeech = { words: speech.words, expiresAt: performance.now() + ECHO_TAIL_MS };
    if (speech.greeting) {
      for (const track of microphone.getAudioTracks()) track.enabled = true;
    }
    if (completed && speech.metadata?.purpose === 'grocery_readback' && typeof speech.metadata.readbackId === 'string') {
      onReadbackComplete?.(speech.metadata.readbackId);
    }
    if (!completed) onPlaybackError?.(PLAYBACK_ERROR);
    speech.resolve(completed);
    setState('listening');
    startNextSpeech();
  }

  function currentPlayback() {
    if (activeSpeech?.greeting || activeSpeech?.startedAt !== undefined) return activeSpeech;
    return recentSpeech?.expiresAt > performance.now() ? recentSpeech : null;
  }

  function caption(event, role, final) {
    const key = `${role}:${event.item_id ?? event.response_id ?? ''}:${event.content_index ?? 0}`;
    const previous = captions.get(key) ?? '';
    const text = final ? (event.transcript ?? event.text ?? previous) : previous + (event.delta ?? '');
    if (final) captions.delete(key);
    else captions.set(key, text);
    if (text.trim()) onCaption?.({ role, text, final });
  }

  function markPlayback(responseId) {
    if (!responseId || activeSpeech?.responseId !== responseId || activeSpeech.startedAt !== undefined) return;
    activeSpeech.startedAt = performance.now();
    setState('speaking');
  }

  function finishResponse(response) {
    const speech = activeSpeech;
    if (!speech?.responseId || speech.responseId !== response?.id || speech.playbackTimer) return;
    if (response.status !== 'completed') {
      finishSpeech(false);
      return;
    }
    clearTimeout(speech.timeout);
    const durationMs = (response.usage?.tts?.audio_seconds ?? 0) * 1000;
    const elapsedMs = speech.startedAt === undefined ? 0 : performance.now() - speech.startedAt;
    // `response.done` ends synthesis; the browser can still have RTP audio queued.
    speech.playbackTimer = setTimeout(() => finishSpeech(true), Math.max(350, durationMs - elapsedMs + 350));
  }

  let resolveReady;
  let rejectReady;
  const sessionReady = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // The connection can fail during signaling before the caller starts awaiting the acknowledgment.
  sessionReady.catch(() => {});

  function receive({ data }) {
    if (lifetime.signal.aborted) return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }

    switch (event.type) {
      case 'session.updated':
        if (!ready) resolveReady();
        break;
      case 'input_audio_buffer.speech_started': {
        const playback = currentPlayback();
        if (playback && event.item_id) {
          if (echoCandidates.size >= 32) echoCandidates.delete(echoCandidates.keys().next().value);
          echoCandidates.set(event.item_id, playback);
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.delta':
        if (!currentPlayback() && !echoCandidates.has(event.item_id) && !finalizedUserItems.has(event.item_id)) {
          caption(event, 'user', false);
        }
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const item = event.item_id ?? event.event_id;
        if (item && finalizedUserItems.has(item)) break;
        if (item) finalizedUserItems.add(item);
        const playback = echoCandidates.get(item) ?? currentPlayback();
        echoCandidates.delete(item);
        // The greeting uses a muted outbound track. Later replies preserve a genuine overlapping turn.
        if (activeSpeech?.greeting || playback?.greeting || (playback && matchesPlayback(event.transcript, playback))) break;
        caption(event, 'user', true);
        break;
      }
      case 'response.content_part.added':
        if (['audio', 'output_audio'].includes(event.part?.type)) markPlayback(event.response_id);
        break;
      case 'response.output_audio_transcript.delta':
        if (event.response_id && activeSpeech?.responseId === event.response_id) {
          markPlayback(event.response_id);
          caption(event, 'assistant', false);
        }
        break;
      case 'response.output_audio_transcript.done':
        if (event.response_id && activeSpeech?.responseId === event.response_id) caption(event, 'assistant', true);
        break;
      case 'response.done':
        finishResponse(event.response);
        break;
      case 'response.speak.acknowledged':
        if (activeSpeech?.requestId === event.request_event_id) {
          if (event.accepted && event.response_id) activeSpeech.responseId = event.response_id;
          else finishSpeech(false);
        }
        break;
      case 'error': {
        const { type, code, event_id: requestId } = event.error ?? {};
        if (!ready || type === 'authentication_error' || code === 'token_expired') fail(new Error(CONNECTION_ERROR));
        else if (activeSpeech && activeSpeech.requestId === requestId) finishSpeech(false);
        break;
      }
    }
  }

  signal?.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', stop, { once: true });
  if (signal?.aborted) stop();
  lifetime.signal.throwIfAborted();

  let connectTimer;
  try {
    setState('connecting');
    const capture = navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }).then((stream) => {
      if (lifetime.signal.aborted) stream.getTracks().forEach((track) => track.stop());
      else microphone = stream;
    }).catch((error) => { throw microphoneError(error); });
    await abortable(capture, lifetime.signal);

    const network = new AbortController();
    const deadline = AbortSignal.any([lifetime.signal, network.signal]);
    connectTimer = setTimeout(() => network.abort(new Error(CONNECTION_ERROR)), 25000);
    const configResponse = await fetch('/api/voice/session', {
      method: 'POST', cache: 'no-store', signal: deadline,
    });
    if (!configResponse.ok) {
      const configError = await configResponse.json().catch(() => null);
      throw new Error(configError?.error ?? CONNECTION_ERROR);
    }
    const { token, iceServers } = await configResponse.json();
    if (!token) throw new Error(CONNECTION_ERROR);

    peer = new RTCPeerConnection({ iceServers });
    channel = peer.createDataChannel('oai-events', { ordered: true });
    audio = document.createElement('audio');
    audio.autoplay = true;
    audio.hidden = true;
    document.body.append(audio);

    for (const track of microphone.getAudioTracks()) {
      track.enabled = false;
      peer.addTrack(track, microphone);
      track.addEventListener('ended', () => {
        fail(new Error('The microphone disconnected. Check it, then tap the robot to reconnect.'));
      });
    }

    peer.addEventListener('track', ({ track }) => {
      if (lifetime.signal.aborted) return;
      audio.srcObject = new MediaStream([track]);
      audio.play().catch(() => fail(new Error('Daylight could not play audio. Tap the robot to try again.')));
    });
    peer.addEventListener('connectionstatechange', () => {
      clearTimeout(disconnectTimer);
      if (['failed', 'closed'].includes(peer.connectionState)) fail(new Error(CONNECTION_ERROR));
      if (peer.connectionState === 'disconnected') {
        disconnectTimer = setTimeout(() => fail(new Error(CONNECTION_ERROR)), 5000);
      }
    });
    channel.addEventListener('message', receive);
    channel.addEventListener('close', () => fail(new Error(CONNECTION_ERROR)));
    channel.addEventListener('error', () => fail(new Error(CONNECTION_ERROR)));
    channel.addEventListener('open', () => send({
      type: 'session.update',
      session: {
        type: 'realtime',
        model: 'openai/gpt-4o-mini',
        output_modalities: ['audio'],
        tools: [],
        tool_choice: 'none',
        audio: {
          input: {
            transcription: { model: 'inworld/inworld-stt-1', prompts: ['Auntie Mei', 'Daylight'] },
            turn_detection: {
              type: 'semantic_vad', eagerness: 'medium', create_response: false, interrupt_response: false,
            },
          },
          output: { model: 'inworld-tts-2', voice: 'Clive', speed: 0.9 },
        },
      },
    }));

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await waitForIce(peer, deadline);
    const answer = await fetch(INWORLD_CALLS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp', Authorization: `Bearer ${token}` },
      body: peer.localDescription.sdp,
      signal: deadline,
      redirect: 'error',
    });
    if (!answer.ok) throw new Error(CONNECTION_ERROR);
    await peer.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
    await abortable(sessionReady, deadline);
    if (connectionError) throw connectionError;

    ready = true;
    if (greeting?.trim()) void say(greeting, undefined, true);
    else {
      for (const track of microphone.getAudioTracks()) track.enabled = true;
      setState('listening');
    }
    return { stop, say };
  } catch (error) {
    stop();
    if (error.name === 'AbortError' || !(error instanceof TypeError)) throw error;
    throw new Error(CONNECTION_ERROR);
  } finally {
    clearTimeout(connectTimer);
  }
}
