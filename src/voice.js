const INWORLD_CALLS_URL = 'https://api.inworld.ai/v1/realtime/calls';
const CONNECTION_ERROR = 'Voice could not connect. Tap the robot to try again.';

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
  greeting, onState, onCaption, onReadbackComplete, onError, signal,
}) {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    throw new Error('This browser cannot start a voice conversation. Try a browser with microphone access.');
  }

  const lifetime = new AbortController();
  const captions = new Map();
  const finalizedUserItems = new Set();
  let peer;
  let channel;
  let microphone;
  let audio;
  let ready = false;
  let connectionError;
  let state;
  let disconnectTimer;
  let speakingTimer;
  let speakingResponse;
  let speakingSince;

  function setState(next) {
    if (next === state) return;
    state = next;
    onState?.(next);
  }

  function stop() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    clearTimeout(disconnectTimer);
    clearTimeout(speakingTimer);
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
    channel.send(JSON.stringify(event));
    return true;
  }

  function say(text, metadata) {
    if (typeof text !== 'string' || !text.trim()) return false;
    return send({ type: 'response.speak', text, ...(metadata ? { metadata } : {}) });
  }

  function caption(event, role, final) {
    const key = `${role}:${event.item_id ?? event.response_id ?? ''}:${event.content_index ?? 0}`;
    const previous = captions.get(key) ?? '';
    const text = final ? (event.transcript ?? event.text ?? previous) : previous + (event.delta ?? '');
    if (final) captions.delete(key);
    else captions.set(key, text);
    if (text.trim()) onCaption?.({ role, text, final });
  }

  function startSpeaking(responseId) {
    if (speakingResponse === responseId) return;
    clearTimeout(speakingTimer);
    speakingResponse = responseId;
    speakingSince = performance.now();
    setState('speaking');
  }

  function finishSpeaking(response) {
    if (speakingResponse !== response.id) return;
    const duration = response.usage?.tts?.audio_seconds ?? 0;
    const tail = response.status === 'completed'
      ? Math.max(350, duration * 1000 - (performance.now() - speakingSince) + 250)
      : 0;
    clearTimeout(speakingTimer);
    speakingTimer = setTimeout(() => {
      speakingResponse = undefined;
      setState('listening');
    }, tail);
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
      case 'conversation.item.input_audio_transcription.delta':
        if (!finalizedUserItems.has(event.item_id)) caption(event, 'user', false);
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const item = event.item_id ?? event.event_id;
        if (item && finalizedUserItems.has(item)) break;
        if (item) finalizedUserItems.add(item);
        caption(event, 'user', true);
        break;
      }
      case 'response.content_part.added':
        if (['audio', 'output_audio'].includes(event.part?.type)) startSpeaking(event.response_id);
        break;
      case 'response.output_audio_transcript.delta':
        startSpeaking(event.response_id);
        caption(event, 'assistant', false);
        break;
      case 'response.output_audio_transcript.done':
        caption(event, 'assistant', true);
        break;
      case 'response.done': {
        const { response } = event;
        if (!response) break;
        finishSpeaking(response);
        const { metadata } = response;
        if (response.status === 'completed' && metadata?.purpose === 'grocery_readback' && typeof metadata.readbackId === 'string') {
          onReadbackComplete?.(metadata.readbackId);
        }
        break;
      }
      case 'response.speak.acknowledged':
        if (!event.accepted) fail(new Error(CONNECTION_ERROR));
        break;
      case 'error':
        if (event.error?.code !== 'conversation_already_has_active_response') {
          fail(new Error(CONNECTION_ERROR));
        }
        break;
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
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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
              type: 'semantic_vad', eagerness: 'medium', create_response: false, interrupt_response: true,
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
    setState('listening');
    if (greeting) say(greeting);
    for (const track of microphone.getAudioTracks()) track.enabled = true;
    return { stop, say };
  } catch (error) {
    stop();
    if (error.name === 'AbortError' || !(error instanceof TypeError)) throw error;
    throw new Error(CONNECTION_ERROR);
  } finally {
    clearTimeout(connectTimer);
  }
}
