export const RECORDING_STATES = Object.freeze({
  IDLE: 'idle',
  REQUESTING_PERMISSION: 'requesting_permission',
  RECORDING: 'recording',
  PAUSED: 'paused',
  RESUMING: 'resuming',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  ERROR: 'error'
});

const transitions = {
  idle: {
    START: 'requesting_permission',
    FAILED: 'error',
    RESET: 'idle'
  },
  requesting_permission: {
    PERMISSION_GRANTED: 'recording',
    STARTED: 'recording',
    FAILED: 'error',
    CANCEL: 'idle',
    RESET: 'idle'
  },
  recording: {
    PAUSE: 'paused',
    STOP: 'processing',
    LIMIT_REACHED: 'processing',
    COMPLETED: 'completed',
    FAILED: 'error',
    INTERRUPTED: 'error',
    RESET: 'idle'
  },
  paused: {
    RESUME: 'resuming',
    STOP: 'processing',
    FAILED: 'error',
    INTERRUPTED: 'error',
    RESET: 'idle'
  },
  resuming: {
    RESUMED: 'recording',
    FAILED: 'error',
    STOP: 'processing',
    RESET: 'idle'
  },
  processing: {
    COMPLETED: 'completed',
    FAILED: 'error',
    RESET: 'idle'
  },
  completed: {
    START: 'requesting_permission',
    FAILED: 'error',
    RESET: 'idle'
  },
  error: {
    START: 'requesting_permission',
    FAILED: 'error',
    RESET: 'idle'
  }
};

export function canTransitionRecordingState(state, event) {
  return Boolean(transitions[state]?.[event]);
}

export function transitionRecordingState(state, event) {
  const next = transitions[state]?.[event];
  if (!next) {
    throw new Error(`Invalid recording transition: ${state} -> ${event}`);
  }
  return next;
}

export function isCurrentRecordingSession(activeSessionId, eventSessionId) {
  return activeSessionId === eventSessionId;
}

export function getDefaultSpeechProvider(browserSupported) {
  return browserSupported ? 'browser' : 'manual';
}

export function appendTranscriptSegment(existing, segment, segmentId, seenSegments) {
  if (typeof existing !== 'string' || typeof segment !== 'string' || !(seenSegments instanceof Set)) {
    throw new TypeError('Transcript segment and deduplication set are required');
  }
  if (seenSegments.has(segmentId)) return existing;
  seenSegments.add(segmentId);
  if (!segment) return existing;
  if (!existing || /\s$/u.test(existing) || /^\s/u.test(segment)) {
    return existing + segment;
  }
  return `${existing} ${segment}`;
}
