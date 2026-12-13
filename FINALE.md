# MediScribe AI • Finale guide

Hackathon prototype for synthetic consultations only. Never enter real identities, medical records or recordings. Clinical accuracy, security for production use and digital signature compliance have not been established.

## Start locally

Use Node 26 or later. Open PowerShell at the repository root on `finale-upgrade`. Run `npm.cmd run install:all` only if dependencies are missing. Run `npm.cmd run finale` and wait for the local URL. Open [the demo](http://127.0.0.1:4389) in Chrome or Edge and choose Doctor → Fill Demo → Sign In. The first catalog load can take time. The command rebuilds the client, serves client/dist on loopback and uses data/finale-demo.db. Saved records survive restarts. Sign in again after a restart. Stop with Ctrl+C before relaunching. To use a different port set FINALE_PORT in the local environment.

No API keys are required. For optional services create **.env.finale** at the repository root in a local editor. This path is Git-ignored. Fill only the values you have, without angle brackets, and restart the finale command. Keep keys out of chat, screenshots, client code and VITE variables.

```dotenv
SARVAM_API_KEY=
GEMINI_API_KEY=
EXTERNAL_SPEECH_ENABLED=true
SARVAM_STT_TIMEOUT_MS=25000
```

Obtain credentials from [Sarvam](https://dashboard.sarvam.ai/) and [Google AI Studio](https://aistudio.google.com/apikey). Audio consent and Gemini transcript consent are separate. Browser recognition can send audio to the browser vendor and needs a manually selected language. Disable speech with EXTERNAL_SPEECH_ENABLED=false and leave Gemini blank for local typed input. No provider can reliably remove identifying details from live speech before transmission.

## Demonstrate Speak → Review → Approve

Before the demo, run `node server/scripts/checkProviders.js` from the repository root for an optional live check. This consumes provider quota. Add `gemini` or `sarvam` to check one service. The script uses only the two keys in .env.finale and prints no keys or raw responses. Windows speech synthesis generates an English test clip in memory. Gemini receives a fixed multilingual text fixture. A successful check verifies those samples only. Restart the finale server after key changes. Git ignores the file, but OneDrive can still sync it.

Sarvam starts in Code-mix mode with automatic detection for new consultations. If transcription fails, the app switches to manual input and keeps existing text. Select browser recognition explicitly to start another recording. Failed audio is never forwarded to a second provider.

1. Select a hospital and synthetic patient. Confirm identity, prior history and allergy information. New registrations create unclaimed records. Use a seeded patient with a login for the patient portal demonstration.
2. With permission, start speaking and include symptoms, observations, a clearly stated plan and follow-up. Pause and resume. Stop explicitly. Check that one analysis populates the editable fields. For the no-microphone path, paste and choose Extract prescription suggestions.
3. Compare the evidence with the spoken words. Resolve names, review flags, fill any omissions from the synthetic scenario and save. Refresh and resume. Only approve after checking the saved draft. Show the print preview and use the browser dialog for PDF.
4. Sign out. For the Bengaluru Lakshmi demo record, choose Patient, Fill Demo and change the synthetic email to lakshmi.patient@demo.mediscribe.local. Verify that the approved record appears and drafts stay private. Show consent controls. The admin demo can update hospital details or link a verified doctor by registration number.

## Technical walkthrough

One recording supplies notes and prescription fields, reducing repeated entry across forms. React maintains editable text, scopes callbacks to a consultation and marks changes for review. [Sarvam REST](https://docs.sarvam.ai/api-reference/speech-to-text/transcribe) uses Saaras v4 with unknown language for detection, plus selectable verbatim and code-mixed modes. The client buffers up to twelve 25-second clips in memory and submits them sequentially on stop. Check clip boundaries and missing segments. Browser interruption can leave interim speech needing manual acceptance.

Express checks doctor identity, affiliation and consultation ownership. The independent parser retains offsets into the original transcript, normalizes spoken quantities, separates intent and associates fields by sentence and clause. The bundled RxNorm snapshot contains 47,682 concepts and 93,556 terms. The matcher ranks terminology and local brand candidates. Similarity does not prove identity. Duplicate warnings cover shared matched concepts and aliases, with incomplete coverage for combinations and distinct product records.

With explicit opt-in in demo mode, [Gemini structured output](https://ai.google.dev/gemini-api/docs/structured-output) classifies verbatim passages. Local extraction returns first; a separately authorized request applies Gemini context only if the consultation and transcript are still current. The [generateContent request](https://ai.google.dev/api/generate-content) has a 12-second deadline, a 1,536-token output cap and at most 16 exact-quote suggestions. Only unique exact quotes can fill missing text fields or a follow-up date. Other classifications remain review suggestions. Exact quotes can still be misclassified. Rules determine prescription fields and run again during approval. Errors keep the local result. No prompt can approve an order.

SQL.js stores records locally. Cross-hospital history uses scoped patient consent. Revocation leaves existing local encounters accessible. Admin actions affect only the managed hospital and create audit events. Approval checks evidence, required fields and allergy acknowledgments. The catalog is incomplete and does not establish treatment safety.

## Off-script acceptance checklist

Run `npm.cmd test` and `npm.cmd run build --prefix client`. Record pass or failure separately for each environment.

- **Automated** — synthetic parser and catalog fixtures, mock provider errors and quota, access boundaries, consent expiry and revocation, registration, hospital actions, draft persistence and approval checks. These tests do not measure speech accuracy.
- **Browser** — checked doctor login, pasted mixed-language extraction, repeated quantity, candidate review, save, reload, resume, explicit approval, matching patient retrieval and both previews. Print hardware and PDF output remain unchecked.
- **Microphone** — try unfamiliar English, Hindi and Kannada with native and Romanized text. Switch languages halfway. Pause around a number, deny access, interrupt recognition and test a recording longer than 25 seconds. Compare every word with the source. Verify no duplicate rows and no automatic approval.
- **Live providers, 12 December 2026** — Sarvam detected English from Windows synthesis. Sarvam-generated Hindi and Kannada clips with an English sentence returned hi-IN and kn-IN and preserved the English sentence. Both Romanized samples read by an English voice returned en-IN with errors. Same-provider synthesis can make this test easier than natural speech. Live Gemini returned source-backed fields on a multilingual sample.
- **Browser with live services** — a simulated recorder supplied synthetic English audio. Stop triggered one extraction. Sarvam misheard “Cetirizine” as “Ketorize”. The draft flagged it as unknown. Correcting the transcript and reanalyzing locally produced one matching row. No approval was performed in this check. Retest on a physical microphone and check every name and number.
- **Adversarial review** — dictate a historical medicine, an allergy, a correction and two different plans with instructions before one name. Try an ambiguous shared duration, an unknown brand, a repeated amount and a missing strength. Edit one row manually, change the transcript and analyze again. Check stale rows and corrections. Test session expiry and a hospital switch during a request.
- **Access** — grant then revoke scoped history access, test another doctor, and inspect audit activity. Check that another patient cannot see the record. Use only synthetic test accounts.

Coverage is limited for unrestricted conversational wording, transliterations and mixed intent. Save before refreshing. Unsaved audio cannot be restored. Wake-word activation is opt-in and requires separate browser-speech consent; keep manual activation available. Physical-microphone and wake-word-trigger behavior still need a clinician-device check. Printing remains an explicit browser action.

## Final stabilization — 12 December 2026

- **Extraction:** fuzzy/phonetic catalog candidates now require direct medicine context; ordinary words such as “after” no longer qualify just because they resemble a catalog name. Added support for “morning and at night.” Corrections, empty missing fields and unknown names remain review-safe.
- **Coordination:** local drafts no longer wait for Gemini. Context analysis is separate, consent-gated, and ignores stale responses; its smaller output budget and 12-second deadline limit optional latency. A live Gemini check passed using only the fixed synthetic fixture. No live patient data was sent.
- **Verification:** `npm.cmd test` passed (128/128); `npm.cmd run build --prefix client` passed. The 4389 `/api/health` endpoint returned HTTP 200 with the full catalog ready. On a disposable in-memory instance, browser smoke checks covered doctor, patient and admin sign-in, a synthetic consultation, one auto-saved Dolo suggestion with frequency/duration/instructions, patient consent controls and admin doctor-access controls. The 0.06-second extraction returned one medicine; no false “after” candidate appeared.
- **Remaining:** the existing 4389 process was left untouched and must be restarted to load the updated backend. Physical-microphone accuracy, wake-word consent/trigger, approval and printing were not manually exercised in this pass. Natural multilingual phrasing remains broader than the deterministic patterns; approval and printing still require explicit clinician action.

## Finale upgrade — 13 December 2026

- [x] **Local Sherpa-ONNX wake word & live voice commands:** Installed `sherpa-onnx-node` in `server/`, added `server/config/kws-keywords.txt`, `server/services/wakeWordSpotter.js`, `/api/speech/kws/*` routes, and `client/src/services/speech/localKwsClient.js` wired into `VoiceDictation.jsx` for opt-in `"MediScribe"` wake-word activation and live `"Pause"`, `"Resume"`, and `"Stop"` voice commands during Sarvam/Browser recording.
- [x] **Doctor appointments:** Added `GET /api/consultations/appointments` and `appointment_id` linking in `POST /api/consultations`, plus the Scheduled Appointments card with direct Start Consultation navigation in `DoctorDashboard.jsx`.
- [x] **Centralized settings & appearance:** Added `darkMode: 'class'` in `client/tailwind.config.js`, `html.dark` theme rules in `client/src/index.css`, `AppearanceControl.jsx`, and lifted `appearance` (`system` / `light` / `dark`) to `App.jsx` across Login, Doctor, Patient, and Hospital Admin portals.
- [x] **Verification:** `npm.cmd test` passed (134/134) and `npm.cmd run build:client` passed. Physical microphone wake-word and live pause/resume/stop voice-command trigger accuracy still require hands-on microphone verification.
