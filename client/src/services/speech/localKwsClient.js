const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 5120; // 320ms at 16 kHz

export function downsampleToInt16(float32Input, inputSampleRate, targetSampleRate = TARGET_SAMPLE_RATE) {
  if (!float32Input || float32Input.length === 0) return new Int16Array(0);
  if (inputSampleRate === targetSampleRate) {
    const out = new Int16Array(float32Input.length);
    for (let i = 0; i < float32Input.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, float32Input[i]));
      out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return out;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.floor(float32Input.length / ratio);
  const out = new Int16Array(outputLength);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < outputLength) {
    const nextOffsetBuffer = Math.round((offsetResult + 1) * ratio);
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer && i < float32Input.length; i += 1) {
      accum += float32Input[i];
      count += 1;
    }
    const sample = count > 0 ? accum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult += 1;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

export async function fetchLocalKwsStatus() {
  const response = await fetch('/api/speech/kws/status', { credentials: 'include' });
  if (!response.ok) return { available: false };
  return response.json();
}

export async function startLocalKwsListener({
  existingStream = null,
  audioContext: sharedAudioContext = null,
  retainAudioContext = false,
  mode = 'wake',
  onCommand,
  onStatus,
  onError
}) {
  let closed = false;
  let ownsStream = false;
  let stream = existingStream;
  let ownsAudioContext = false;
  let sessionId = '';
  let audioContext = sharedAudioContext;
  let source = null;
  let processor = null;
  let silentGain = null;
  let pendingSamples = [];
  let inFlight = false;
  let lastTriggerAt = 0;
  let receivedAudioCallback = false;
  let audioCallbackTimer = null;

  async function cleanup() {
    if (closed) return;
    closed = true;
    try { processor?.disconnect(); } catch { }
    try { source?.disconnect(); } catch { }
    try { silentGain?.disconnect(); } catch { }
    if (audioCallbackTimer) clearTimeout(audioCallbackTimer);
    if (ownsAudioContext && !retainAudioContext) {
      try { await audioContext?.close(); } catch { }
    }
    if (ownsStream && stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    if (sessionId) {
      const closingId = sessionId;
      sessionId = '';
      fetch(`/api/speech/kws/session/${encodeURIComponent(closingId)}`, {
        method: 'DELETE',
        credentials: 'include'
      }).catch(() => {});
    }
  }

  try {
    // Resume Web Audio before any network or permission awaits. AudioContexts created
    // after those awaits can remain suspended in browsers, while the UI looked ready.
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error('Web Audio API is unavailable');
    if (!audioContext || audioContext.state === 'closed') {
      audioContext = new AudioCtx();
      ownsAudioContext = true;
    }
    if (audioContext.state === 'suspended') await audioContext.resume();
    if (audioContext.state !== 'running') {
      throw new Error('Browser audio capture is suspended. Use the manual microphone controls to continue.');
    }
    onStatus?.('starting');

    const sessionRes = await fetch('/api/speech/kws/session', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode })
    });
    if (!sessionRes.ok) {
      const err = await sessionRes.json().catch(() => ({}));
      throw new Error(err.error || 'Local keyword spotter is unavailable');
    }
    const sessionData = await sessionRes.json();
    sessionId = sessionData.sessionId || '';
    if (sessionData?.mode !== mode) {
      throw new Error(`Wake-word server mode mismatch: requested ${mode}, received ${sessionData?.mode || 'unknown'}. Restart the local app server.`);
    }
    const requiredKeywords = mode === 'commands'
      ? ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP']
      : ['MEDISCRIBE'];
    const allowedKeywords = new Set([...requiredKeywords, 'STOP']);
    if (requiredKeywords.some((keyword) => !sessionData.keywords?.includes(keyword)) ||
        sessionData.keywords?.some((keyword) => !allowedKeywords.has(keyword))) {
      throw new Error(`Wake-word server loaded the wrong ${mode} keyword configuration. Restart the local app server.`);
    }
    if (closed) {
      await cleanup();
      return { stop: cleanup };
    }

    if (!stream) {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone access is unavailable in this browser');
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      ownsStream = true;
      if (closed) {
        await cleanup();
        return { stop: cleanup };
      }
    }

    source = audioContext.createMediaStreamSource(stream);
    processor = audioContext.createScriptProcessor(4096, 1, 1);

    const flushChunk = async (int16Chunk) => {
      if (closed || !sessionId || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch('/api/speech/kws/chunk', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-kws-session-id': sessionId,
            'x-pcm-format': 'int16',
            'x-sample-rate': String(TARGET_SAMPLE_RATE)
          },
          body: int16Chunk.buffer
        });
        if (!res.ok || closed) return;
        const result = await res.json();
        if (result?.detected && result?.command) {
          const now = Date.now();
          if (now - lastTriggerAt > 1500) {
            lastTriggerAt = now;
            onCommand?.(result);
          }
        }
      } catch {
        // Ignore transient chunk failures while streaming
      } finally {
        inFlight = false;
      }
    };

    processor.onaudioprocess = (event) => {
      if (closed || !sessionId) return;
      const input = event.inputBuffer.getChannelData(0);
      if (!receivedAudioCallback) {
        receivedAudioCallback = true;
        if (audioCallbackTimer) clearTimeout(audioCallbackTimer);
        onStatus?.('ready');
      }
      const pcm16 = downsampleToInt16(input, audioContext.sampleRate, TARGET_SAMPLE_RATE);
      for (let i = 0; i < pcm16.length; i += 1) {
        pendingSamples.push(pcm16[i]);
      }
      if (pendingSamples.length >= CHUNK_SAMPLES && !inFlight) {
        const chunk = new Int16Array(pendingSamples.splice(0, CHUNK_SAMPLES));
        void flushChunk(chunk);
      }
    };

    source.connect(processor);
    // ScriptProcessor needs an output connection to keep callbacks flowing. A zero-gain
    // sink keeps the mic signal out of speakers and prevents acoustic feedback.
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;
    processor.connect(silentGain);
    silentGain.connect(audioContext.destination);
    audioCallbackTimer = setTimeout(() => {
      if (closed || receivedAudioCallback) return;
      const error = new Error('The browser audio processor received no microphone frames. Check microphone permission, then use the manual controls.');
      void cleanup().then(() => onError?.(error));
    }, 3000);
  } catch (error) {
    await cleanup();
    onError?.(error);
  }

  return { stop: cleanup, audioContext };
}
