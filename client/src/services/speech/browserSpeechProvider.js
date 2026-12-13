export function getBrowserSpeechConstructor(target = globalThis) {
  return target.SpeechRecognition || target.webkitSpeechRecognition || null;
}

export function createBrowserSpeechSession({
  language,
  onStarted,
  onInterim,
  onFinal,
  onError,
  onEnded,
  target = globalThis
}) {
  const SpeechRecognition = getBrowserSpeechConstructor(target);
  if (!SpeechRecognition) {
    throw new Error('Browser speech recognition is not supported');
  }

  const recognition = new SpeechRecognition();
  const sessionId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const processedResultIndices = new Set();
  let stopReason = 'unexpected';
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.lang = language;

  recognition.onstart = () => onStarted?.();
  recognition.onresult = (event) => {
    const interim = [];
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      const text = result[0]?.transcript;
      if (typeof text !== 'string' || !text) continue;
      if (result.isFinal) {
        const resultId = `${sessionId}:${index}`;
        if (!processedResultIndices.has(resultId)) {
          processedResultIndices.add(resultId);
          onFinal?.(text, resultId);
        }
      } else {
        interim.push(text);
      }
    }
    onInterim?.(interim.join(''));
  };
  recognition.onerror = (event) => onError?.({
    code: event.error || 'unknown',
    message: event.message || ''
  });
  recognition.onend = () => onEnded?.({ reason: stopReason });

  return {
    start() {
      recognition.start();
    },
    stop(reason = 'stop') {
      stopReason = reason;
      recognition.stop();
    },
    abort() {
      stopReason = 'abort';
      recognition.abort?.();
    }
  };
}
