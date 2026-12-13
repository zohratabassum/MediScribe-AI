import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const DEFAULT_MODEL_DIR = path.resolve(
  __dirname,
  '../../client/public/models/sherpa-kws/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20'
);
const DEFAULT_KEYWORDS_FILE = path.resolve(__dirname, '../config/kws-keywords.txt');
const WAKE_KEYWORDS_FILE = path.resolve(__dirname, '../config/kws-wake-keywords.txt');
const COMMAND_KEYWORDS_FILE = path.resolve(__dirname, '../config/kws-command-keywords.txt');
const DEMO_COMMAND_KEYWORDS_FILE = path.resolve(__dirname, '../config/kws-demo-command-keywords.txt');
const SESSION_TTL_MS = 5 * 60 * 1000;

export const KEYWORD_TO_COMMAND = Object.freeze({
  MEDISCRIBE: 'wake',
  MEDISCRIBE_PAUSE: 'pause',
  MEDISCRIBE_STOP: 'stop',
  STOP: 'stop'
});

function resolveModelPaths(modelDir = DEFAULT_MODEL_DIR, keywordsFile = DEFAULT_KEYWORDS_FILE) {
  return {
    modelDir,
    keywordsFile,
    encoder: path.join(modelDir, 'encoder-epoch-13-avg-2-chunk-16-left-64.int8.onnx'),
    decoder: path.join(modelDir, 'decoder-epoch-13-avg-2-chunk-16-left-64.onnx'),
    joiner: path.join(modelDir, 'joiner-epoch-13-avg-2-chunk-16-left-64.int8.onnx'),
    tokens: path.join(modelDir, 'tokens.txt')
  };
}

export function createWakeWordSpotter({
  modelDir = DEFAULT_MODEL_DIR,
  keywordsFile = DEFAULT_KEYWORDS_FILE,
  keywordsScore = 1.2,
  keywordsThreshold = 0.25,
  standaloneStopEnabled = process.env.MEDISCRIBE_DEMO_STANDALONE_STOP === 'true'
} = {}) {
  const paths = resolveModelPaths(modelDir, keywordsFile);
  const modeKeywords = Object.freeze({
    wake: Object.freeze(['MEDISCRIBE']),
    commands: Object.freeze(standaloneStopEnabled
      ? ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP', 'STOP']
      : ['MEDISCRIBE_PAUSE', 'MEDISCRIBE_STOP'])
  });
  let sherpa = null;
  const spotters = new Map();
  const initErrors = new Map();
  const sessions = new Map();

  function getSpotter(mode = 'default') {
    if (spotters.has(mode)) return spotters.get(mode);
    if (initErrors.has(mode)) throw new Error(initErrors.get(mode));
    const keywordsFile = mode === 'wake'
      ? WAKE_KEYWORDS_FILE
      : mode === 'commands'
        ? standaloneStopEnabled ? DEMO_COMMAND_KEYWORDS_FILE : COMMAND_KEYWORDS_FILE
        : paths.keywordsFile;
    const requiredFiles = [paths.encoder, paths.decoder, paths.joiner, paths.tokens, keywordsFile];
    const missing = requiredFiles.filter((filePath) => !fs.existsSync(filePath));
    if (missing.length > 0) {
      const error = `Missing Sherpa-ONNX KWS files: ${missing.map((f) => path.basename(f)).join(', ')}`;
      initErrors.set(mode, error);
      throw new Error(error);
    }
    try {
      sherpa = require('sherpa-onnx-node');
      const spotter = new sherpa.KeywordSpotter({
        featConfig: { sampleRate: 16000, featureDim: 80 },
        modelConfig: {
          transducer: {
            encoder: paths.encoder,
            decoder: paths.decoder,
            joiner: paths.joiner
          },
          tokens: paths.tokens,
          numThreads: 1,
          debug: 0
        },
        maxActivePaths: 4,
        numTrailingBlanks: 1,
        keywordsScore,
        keywordsThreshold,
        keywordsFile
      });
      spotters.set(mode, spotter);
      return spotter;
    } catch (error) {
      const message = error?.message || 'Failed to initialize Sherpa-ONNX KeywordSpotter';
      initErrors.set(mode, message);
      throw new Error(message);
    }
  }

  function pruneExpiredSessions(now = Date.now()) {
    for (const [id, session] of sessions.entries()) {
      if (now - session.lastActiveAt > SESSION_TTL_MS) {
        sessions.delete(id);
      }
    }
  }

  function isAvailable() {
    let error = '';
    try {
      getSpotter('wake');
      getSpotter('commands');
    } catch (err) { error = err?.message || 'Sherpa-ONNX is unavailable'; }
    const available = !error;
    return {
      available,
      engine: 'sherpa-onnx-node',
      keywords: [...new Set(Object.values(modeKeywords).flat())],
      commands: [...new Set(Object.entries(KEYWORD_TO_COMMAND)
        .filter(([keyword]) => keyword !== 'STOP' || standaloneStopEnabled)
        .map(([, command]) => command))],
      modeKeywords,
      ...(available ? {} : { error })
    };
  }

  function createSession(userId, mode = 'wake') {
    if (!Object.hasOwn(modeKeywords, mode)) throw new Error('Unsupported KWS session mode');
    const spotter = getSpotter(mode);
    pruneExpiredSessions();
    const sessionId = crypto.randomUUID();
    const stream = spotter.createStream();
    sessions.set(sessionId, {
      userId,
      spotter,
      stream,
      mode,
      lastActiveAt: Date.now()
    });
    return {
      sessionId,
      mode,
      keywords: modeKeywords[mode]
    };
  }

  function decodeStream(activeSpotter, stream) {
    while (activeSpotter.isReady(stream)) {
      activeSpotter.decode(stream);
      const result = activeSpotter.getResult(stream);
      if (result?.keyword) {
        activeSpotter.reset(stream);
        return {
          detected: true,
          keyword: result.keyword,
          command: KEYWORD_TO_COMMAND[result.keyword] || null,
          tokens: result.tokens || [],
          timestamps: result.timestamps || []
        };
      }
    }
    return { detected: false, keyword: '', command: null };
  }

  function processAudioChunk(sessionId, userId, samples, sampleRate = 16000) {
    pruneExpiredSessions();
    const session = sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    session.lastActiveAt = Date.now();
    const floatSamples = samples instanceof Float32Array ? samples : new Float32Array(samples);
    if (floatSamples.length === 0) {
      return { detected: false, keyword: '', command: null };
    }
    session.stream.acceptWaveform({ sampleRate, samples: floatSamples });
    return decodeStream(session.spotter, session.stream);
  }

  function detectFromSamples(samples, sampleRate = 16000, mode = 'default') {
    const spotter = getSpotter(mode);
    const stream = spotter.createStream();
    const floatSamples = samples instanceof Float32Array ? samples : new Float32Array(samples);
    stream.acceptWaveform({ sampleRate, samples: floatSamples });
    stream.acceptWaveform({ sampleRate, samples: new Float32Array(Math.round(sampleRate * 0.8)) });
    return decodeStream(spotter, stream);
  }

  function detectFromWaveFile(wavPath, mode = 'default') {
    const spotter = getSpotter(mode);
    const wave = sherpa.readWave(wavPath);
    return detectFromSamples(wave.samples, wave.sampleRate, mode);
  }

  function closeSession(sessionId, userId) {
    const session = sessions.get(sessionId);
    if (!session || session.userId !== userId) return false;
    sessions.delete(sessionId);
    return true;
  }

  return {
    isAvailable,
    createSession,
    processAudioChunk,
    detectFromSamples,
    detectFromWaveFile,
    closeSession
  };
}

export function pcmBufferToFloat32(buffer, format = 'int16') {
  if (format === 'float32') {
    const usableBytes = buffer.byteLength - (buffer.byteLength % 4);
    const out = new Float32Array(usableBytes / 4);
    for (let i = 0; i < out.length; i += 1) {
      out[i] = buffer.readFloatLE(i * 4);
    }
    return out;
  }
  const usableBytes = buffer.byteLength - (buffer.byteLength % 2);
  const out = new Float32Array(usableBytes / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = buffer.readInt16LE(i * 2) / 32768;
  }
  return out;
}

export const defaultWakeWordSpotter = createWakeWordSpotter();
