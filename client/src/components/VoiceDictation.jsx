import { useState, useEffect, useRef } from 'react';

export default function VoiceDictation({ transcript, onTranscriptChange, onExtract, extracting, patientId }) {
  const [isRecording, setIsRecording] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState('en-IN');
  const [speechSupported, setSpeechSupported] = useState(true);
  const [permissionError, setPermissionError] = useState('');
  const recognitionRef = useRef(null);
  const processedFinalIndicesRef = useRef(new Set());

  const sampleDictations = [
    {
      label: 'English: Fever & Throat Infection (Paracetamol + Azithromycin)',
      text: 'Patient presents with viral fever, throat pain, and mild cough. Prescribing Paracetamol 650 mg twice daily for 3 days after food, and Azithromycin 500 mg once daily for 5 days. Advised adequate hydration and rest.'
    },
    {
      label: 'Hinglish / Hindi: Acidity & Body Pain (Dolo 650 + Pan 40)',
      text: 'Bukhar aur gale mein dard hai. Prescribing Dolo 650 mg subah shaam khane ke baad 3 din ke liye, aur Pan 40 khane se pehle subah ek baar 5 din ke liye.'
    },
    {
      label: 'Kanglish / Kannada: Fever & Rest (Paracetamol)',
      text: 'Jwara mattu kemmu ide. Paracetamol 650 mg belagge mattu raatri ootada nantara 3 dina tagoli. Bisi neeru kudiyiri mattu vishranti thagolli.'
    },
    {
      label: 'Allergy Test: Penicillin Alert (Augmentin for Allergic Patient)',
      text: 'Patient has high fever and severe dental infection. Prescribing Augmentin 625 mg twice daily for 5 days after food and Dolo 650 mg SOS for pain.'
    }
  ];

  useEffect(() => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setSpeechSupported(false);
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = selectedLanguage;


    recognition.onresult = (event) => {
      let finalizedText = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];

        if (
          result.isFinal &&
          !processedFinalIndicesRef.current.has(i)
        ) {
          processedFinalIndicesRef.current.add(i);

          const phrase = result[0]?.transcript?.trim();

          if (phrase) {
            finalizedText += phrase + ' ';
          }
        }
      }

      if (finalizedText.trim()) {
        onTranscriptChange((prev) => {
          const existing = prev.trim();
          return existing
            ? `${existing} ${finalizedText.trim()}`
            : finalizedText.trim();
        });
      }
    };


    recognition.onerror = (event) => {
      if (event.error === 'not-allowed' || event.error === 'permission-denied') {
        setPermissionError('Microphone access was denied. Please allow microphone permission in your browser or type manually.');
      } else if (event.error !== 'no-speech') {
        setPermissionError(`Speech recognition note: ${event.error}. You can also type or use sample dictations.`);
      }
      setIsRecording(false);
    };

    recognition.onend = () => {
      setIsRecording(false);
    };

    recognitionRef.current = recognition;

    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch (_) { }
      }
    };
  }, [selectedLanguage, onTranscriptChange]);

  function toggleRecording() {
    setPermissionError('');
    if (!speechSupported) {
      setPermissionError('Web Speech API is not supported in this browser. Please type directly into the transcript box or choose a sample dictation.');
      return;
    }

    if (isRecording) {
      try {
        recognitionRef.current?.stop();
      } catch (_) { }
      setIsRecording(false);
    } else {
      try {
        if (recognitionRef.current) {
          recognitionRef.current.lang = selectedLanguage;
          processedFinalIndicesRef.current = new Set();
          recognitionRef.current.start();
          setIsRecording(true);
        }
      } catch (err) {
        setPermissionError('Could not start microphone. You can edit the text directly.');
        setIsRecording(false);
      }
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <span>🎙️</span> Voice Consultation Dictation
          </h3>
          <p className="text-xs text-slate-500">
            Dictate in English, Hindi, or Kannada. Speech is transcribed directly into the editable field below.
          </p>
        </div>

        {/* Language selector & Mic control */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedLanguage}
            onChange={(e) => setSelectedLanguage(e.target.value)}
            disabled={isRecording}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 outline-none focus:border-blue-500"
          >
            <option value="en-IN">English (India) · en-IN</option>
            <option value="hi-IN">Hindi (India) · hi-IN</option>
            <option value="kn-IN">Kannada (India) · kn-IN</option>
          </select>

          <button
            type="button"
            onClick={toggleRecording}
            className={`flex items-center gap-2 rounded-lg px-3.5 py-1.5 text-xs font-semibold shadow-sm transition ${isRecording
              ? 'bg-red-600 text-white animate-pulse hover:bg-red-700'
              : 'bg-blue-600 text-white hover:bg-blue-700'
              }`}
          >
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${isRecording ? 'bg-white' : 'bg-red-400'}`}></span>
            {isRecording ? 'Stop Recording' : 'Start Microphone'}
          </button>
        </div>
      </div>

      {/* Recording status pill & Privacy notice */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 border border-slate-200">
        <div className="flex items-center gap-2">
          <span className={`inline-block h-2 w-2 rounded-full ${isRecording ? 'bg-red-500 animate-ping' : 'bg-slate-400'}`}></span>
          <span>Status: {isRecording ? 'Microphone Active — Listening...' : 'Microphone Idle (Ready)'}</span>
        </div>
        <div className="text-slate-500 text-[11px]">
          Privacy Notice: Audio is processed live; raw audio files are never stored.
        </div>
      </div>

      {permissionError && (
        <div className="rounded-lg bg-amber-50 p-2.5 text-xs text-amber-800 border border-amber-200">
          ⚠️ {permissionError}
        </div>
      )}

      {/* Editable Transcript Textarea */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs font-semibold text-slate-700">
            Consultation Transcript (Live Speech / Editable Notes)
          </label>
          <span className="text-[11px] text-slate-400">Click to type or edit anytime</span>
        </div>
        <textarea
          rows={4}
          value={transcript}
          onChange={(e) => onTranscriptChange(e.target.value)}
          placeholder="Speak into microphone or type clinical notes here (e.g., Paracetamol 650 mg twice daily for 3 days after food)..."
          className="w-full rounded-lg border border-slate-300 p-3 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500 font-sans"
        />
      </div>

      {/* Quick Sample Dictation Dropdown & Assistive Extraction */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between pt-1">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-slate-500">Quick Demo Sample:</span>
          <select
            onChange={(e) => {
              if (e.target.value) {
                onTranscriptChange(e.target.value);
                e.target.value = '';
              }
            }}
            defaultValue=""
            className="rounded-lg border border-dashed border-blue-300 bg-blue-50/50 px-2.5 py-1 text-xs text-blue-800 outline-none"
          >
            <option value="" disabled>Select pre-recorded test speech...</option>
            {sampleDictations.map((sample, idx) => (
              <option key={idx} value={sample.text}>{sample.label}</option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={onExtract}
          disabled={extracting || !transcript.trim()}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:opacity-50"
        >
          {extracting ? 'Analyzing Transcript...' : '⚡ Extract Prescription from Transcript'}
        </button>
      </div>
    </div>
  );
}
