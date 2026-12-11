# MediScribe AI

MediScribe AI is a voice-first clinical documentation and prescription-management hackathon prototype. It demonstrates a doctor workflow for recording a consultation, preparing and approving a prescription, and sharing permitted records with a patient. It is not a clinically validated product or a replacement for professional medical judgment.

> **Prototype and data notice:** The built-in accounts and patient records are synthetic demo data. Do not enter real patient information. The project does not claim clinical validation, regulatory compliance, or production readiness.

## Problem and prototype goal

Clinical documentation and prescription preparation can be repetitive, and a patient’s records may be distributed across facilities. This prototype explores whether editable voice dictation, structured prescription drafts, a patient portal, and explicit cross-hospital consent can make those workflows easier to demonstrate.

The application is a hackathon proof of concept. Its presence of a feature should not be interpreted as evidence that the feature is suitable for clinical use.

## Implemented features

- Role-based login for doctors, patients, and hospital administrators.
- Doctor workspace with an active hospital selector, patient search, consultation history, and patient record history subject to hospital and consent checks.
- Modular voice dictation with browser Web Speech, optional Sarvam Saaras v4, editable manual/pasted input, and synthetic demo samples. Speech transcripts remain editable and require clinician review.
- Catalog-based prescription suggestions with allergy-record warnings. Suggestions are assistive only; the doctor must review them and explicitly verify before approval.
- Prescription drafts that can be saved, reopened from consultation history, edited, and completed. Approved prescriptions are locked and can be printed from the application.
- Patient portal for viewing the patient’s own approved prescriptions, managing cross-hospital consent, and reviewing access activity.
- Consent scopes for full history or prescriptions only, with optional doctor-specific grants, expiration, and revocation.
- Ten legacy reference medicines and synthetic demo records, initialized when demo mode is enabled. A separate source-backed RxNorm terminology catalog can be imported offline.

### Voice and API dependencies

The application starts without an external speech API key. Sarvam is optional and is called only by the authenticated server when configured with `SARVAM_API_KEY` and after the clinician explicitly consents to send the active recording segment. Raw audio is held in memory for the request and is not stored by this application. Saaras v4 REST accepts clips up to 30 seconds; the UI caps segments at 25 seconds. Set `SARVAM_STT_TIMEOUT_MS` between 1000 and 30000 (default 25000).

The [Sarvam speech-to-text guide](https://docs.sarvam.ai/api/api-guides-tutorials/speech-to-text/overview) documents Saaras v4 language detection and `transcribe`, `codemix`, and `verbatim` output modes. Automatic language detection and Hindi, Kannada, and English selections are exposed; code-mix behavior has not been validated on genuine clinical audio. Provider-returned transcript text is preserved as returned and remains editable.

Browser Web Speech is a separate, browser-dependent provider and may process audio externally. It is never described as Sarvam or Wispr. Manual typing and pasting remain available without speech-provider configuration. The editable transcript field can receive text from external desktop dictation such as Wispr Flow, but MediScribe cannot verify the source and records that text as manual/pasted. Wispr’s [official API documentation](https://api-docs.wisprflow.ai/quickstart) describes an API requiring exclusive organizational approval; no hackathon-specific access was verified, so no direct Wispr API integration is enabled.

## Roles and workflows

### Doctor

1. Sign in with a seeded doctor account and choose an actively affiliated hospital.
2. Search accessible patients and start a consultation. Cross-hospital patient access is subject to current consent and hospital context.
3. Dictate or type the transcript, optionally request catalog-based prescription suggestions, and review/edit each medicine field.
4. Save an unapproved prescription as a draft. Reopen a saved draft using **Resume Draft** in consultation history.
5. Complete the required fields, explicitly confirm review, and approve. Approval locks the prescription and completes its linked consultation. The approved prescription can then be viewed or printed.

Extraction does not fill in missing strengths, dosage, frequency, duration, or instructions. Ambiguous or absent details require clinician review. A database validation check is not a substitute for clinical judgment.

### Patient

- View only the signed-in patient’s approved prescription history and print a prescription.
- Grant cross-hospital access to a facility, optionally limiting access to a specific affiliated doctor and choosing either **Full Medical History** or **Prescriptions Only**.
- Choose a consent duration or grant indefinite consent, and revoke an active grant. Access checks honor the selected scope, expiration, and revocation.
- Review recent consent and record-access activity in the portal.

### Hospital administrator

The seeded administrator can sign in and view the associated hospital profile. The current administrator screen is a **placeholder**: doctor verification queues, affiliation management, and audit-log inspection are not implemented as administrator UI workflows. Demo doctor verification is seeded for demonstration and does not validate real credentials.

## Architecture and technology

```text
Browser
  React + Vite UI
  ├─ Browser Web Speech API (explicitly selected)
  ├─ MediaRecorder → authenticated server → Sarvam Saaras v4 (optional, explicit consent)
  └─ Editable manual / external desktop-dictation text input
  └─ /api requests
        ├─ Development: Vite proxy → Express on port 3000
        └─ Docker/production: Express serves both API and built UI
              └─ sql.js / SQLite database file
```

- **Frontend:** React 18, Vite 5, Tailwind CSS, and Lucide icons.
- **Backend:** Node.js 26+, Express 4, Helmet, cookie-parser, JSON Web Tokens, and bcryptjs.
- **Storage:** SQLite schema accessed through sql.js (WebAssembly). The application loads the database into memory and persists changes to the configured `.db` file.
- **Authentication:** Signed JWT in an HttpOnly cookie; the server reloads the user record and role for authenticated requests.
- **Deployment:** Multi-stage Docker build; Docker Compose maps port `3000` and mounts a persistent `mediscribe_data` volume at `/app/data`.

## Medicine terminology catalog

The terminology catalog is stored separately from the legacy `medicines` table, whose safety metadata remains mandatory. Catalog imports contain names, aliases, source identifiers, ingredients, and available formulation details only; they do not supply or imply side effects, contraindications, warnings, or prescribing guidance. Existing medicine IDs and prescription references are unchanged.

The standalone [`medicineMatcher.js`](./server/services/medicineMatcher.js) service indexes legacy and terminology names for exact, normalized, bounded fuzzy, and phonetic candidate matching. It preserves transcript offsets and source identifiers, but is not yet connected to the prescription extraction endpoint. Similarity scores are not clinical probabilities; fuzzy, phonetic, and ambiguous results require clinician confirmation. The matcher never substitutes a medicine or infers dosing instructions. The bundled snapshot contains no verified Hindi or Kannada transliteration aliases, and the matcher does not invent them.

The bundled snapshot was derived from the [NLM RxNorm Current Prescribable Content release dated December 7, 2026](https://download.nlm.nih.gov/rxnorm/RxNorm_full_prescribe_12072026.zip). It contains **47,682 source concepts** and covers U.S. terminology, not Indian market authorization or availability. RxNorm CPC is public domain and provided without licensing restrictions; NLM requests product attribution and a clear notice when redistributed data may not reflect the latest release. **This snapshot does not necessarily reflect the latest or most accurate RxNorm data, and is not automatically refreshed.**

To import the bundled snapshot into the configured database, stop any running server first, then run:

```bash
npm --prefix server run import:catalog
```

The importer is transactional and idempotent. It runs locally from the bundled JSONL file and never downloads data. On startup, the application compares a small bundled version manifest with the catalog import marker and stored concept/term counts. It imports the snapshot only when the persistent database is missing or out of date; existing Phase 2A databases are verified without reimporting. Catalog initialization failures leave the app running with the legacy medicine catalog when available and are reflected in health and catalog status. Ephemeral `DB_PATH=:memory:` runs use the legacy fallback unless `MEDICINE_CATALOG_AUTO_INIT=true` is set.

Verified doctors can check readiness with `GET /api/medicines/status` and search with `GET /api/medicines/search?q=<name>&limit=8`. Search is bounded, authenticated, and non-caching; candidates require explicit selection in the prescription workspace. The in-memory matcher is shared per server process and built on the first search rather than on every request.

To explicitly import or update a persistent database, stop any running server first, then run:

```bash
docker compose run --rm --no-deps --entrypoint node mediscribe server/scripts/importMedicineCatalog.js
docker compose up -d
```

To prepare a later CPC release, download it from the official [RxNorm releases page](https://www.nlm.nih.gov/research/umls/rxnorm/docs/rxnormfiles.html), extract it locally, then from the `server` directory run `node scripts/prepareRxNormCpc.js <extracted-release-dir> <output.jsonl> <release-version> <direct-source-url>`. Import that JSONL file with `npm run import:catalog -- <jsonl-path>`. Do not run imports against a database file while the server is using it.

NLM requests this attribution:

> This product uses publicly available data courtesy of the U.S. National Library of Medicine (NLM), National Institutes of Health, Department of Health and Human Services; NLM is not responsible for the product and does not endorse or recommend this or any other product.

The [National List of Essential Medicines (NLEM)](https://pharma-dept.gov.in/sites/default/files/NLEM.pdf) was reviewed as a potential Indian source. The official publication did not provide redistribution terms that could be verified for this use, so NLEM content is **not** bundled or imported. No India-specific brand list is included. The U.S.-focused RxNorm subset and the existing demo catalog must not be presented as a verified Indian-market catalog.

## Run locally

Install Node.js 26 or newer, then from the repository root:

```bash
npm run install:all
```

In separate terminals, start the backend and frontend:

```bash
npm run dev:server
```

```bash
npm run dev:client
```

Open <http://localhost:5173>. Vite proxies `/api` requests to `http://localhost:3000`. In development, demo mode defaults to enabled and the server seeds synthetic data. By default, the database is stored at `data/mediscribe.db`.

## Run with Docker Compose

With Docker Engine/Desktop and the Compose plugin available:

```bash
docker compose up
```

Open <http://localhost:3000>. The image builds the client bundle and serves it from Express. Compose configures demo mode, a persistent database volume, and a container health check against `/api/health`.

Check the health endpoint:

```bash
curl http://localhost:3000/api/health
```

To stop the service while retaining the named database volume:

```bash
docker compose down
```

## Demo accounts

All seeded demo accounts use the password **`DemoPass@2026`**. These identities and their records are synthetic.

| Role | Email | Demo status |
|---|---|---|
| Doctor | `dr.ananya@demo.mediscribe.local` | Verified for demo; affiliated with both seeded hospitals |
| Doctor | `dr.kabir@demo.mediscribe.local` | Verification pending; clinical actions are blocked |
| Patient | `aarav.patient@demo.mediscribe.local` | Synthetic patient with seeded prescription history |
| Patient | `lakshmi.patient@demo.mediscribe.local` | Synthetic patient |
| Hospital administrator | `admin.bengaluru@demo.mediscribe.local` | Bengaluru Care Clinic |
| Hospital administrator | `admin.janata@demo.mediscribe.local` | Janata General Hospital |

Demo doctor verification is a manually seeded demonstration state, not a medical council or identity check.

## Environment variables

The server reads configuration from its process environment. A `.env` file is not required, and the repository does not require an API key to start in demo mode.

| Variable | Default / behavior |
|---|---|
| `NODE_ENV` | `development` when unset. |
| `DEMO_MODE` | Defaults to `true` outside production and `false` in production. When enabled, synthetic demo data is seeded at startup. |
| `PORT` | `3000`. |
| `DB_PATH` | `data/mediscribe.db` relative to the project when unset; use `:memory:` for an in-memory database. |
| `JWT_SECRET` | A random ephemeral secret is generated in development/demo mode if unset; sessions therefore do not survive a server restart. Required when `NODE_ENV=production` and `DEMO_MODE=false`. |
| `COOKIE_SECURE` | Defaults to `false`. Set to `true` when serving over HTTPS. The provided Compose configuration uses `false` for its local demo. |

For a real deployment, configure a strong secret, HTTPS and secure cookies, a protected database and backups, and appropriate operational controls. The demo Compose settings are not a production security profile.

## API overview

The browser uses the same Express server for the following API groups:

- `/api/auth` — login, current session/profile, and logout.
- `/api/consultations` — doctor patient search, consultations, local history, and consent-governed patient history.
- `/api/prescriptions` — extraction suggestions, draft creation and editing, explicit approval, retrieval, and printing data.
- `/api/patients` — patient prescription history, consent management, hospital/doctor metadata, and access activity.
- `/api/health` and `/api/meta` — health and public application metadata.

No separate hosted API or secret-key service is required by these routes.

## Security and privacy notes

- Authenticated routes use server-side role checks; doctor clinical actions require demo verification and active hospital affiliation.
- Direct record retrieval checks the patient/record relationship and requested hospital context. Cross-hospital access checks current, unexpired, applicable consent; prescriptions-only access does not grant consultation-note access.
- Patients can retrieve only their own approved prescriptions; prescription creation verifies that the patient matches the linked consultation.
- The session token is stored in an HttpOnly, SameSite=Lax cookie. Cookie `Secure` is configurable; the local Compose demo disables it.
- Helmet middleware is enabled. Content Security Policy is disabled in the current server setup.
- Audit-log rows are protected by database triggers against update and delete. This is application-level append-only behavior, not cryptographic or tamper-proof audit storage.
- Raw microphone audio is not stored by the application, but browser speech recognition may involve the browser’s provider as described above.

These are prototype safeguards, not a security certification or guarantee. The seeded demo password is public, demo mode uses an ephemeral JWT secret when no secret is supplied, the SQLite file is not encrypted at rest by the application, and operational controls for real patient data are out of scope.

## Tests and verification

Run the backend test suite from the repository root:

```bash
npm test
```

The latest verified run in this workspace passed **84/84 backend tests**. Coverage includes authentication/configuration, database migration and catalog import behavior, clinical safety, consultation and prescription workflows, patient isolation, consent expiration and revocation, speech-provider authorization and error handling, recording lifecycle, and mocked transcription responses.

Docker verification status:

- `docker compose config --quiet` — **passed** (Compose configuration parsed).
- Docker engine — **unavailable** because the Docker Desktop daemon was not running (`dockerDesktopLinuxEngine` named pipe not found); an image build and container startup were not tested.

The frontend production build passed with `npm run build:client`. An authenticated synthetic-data browser smoke test verified editable manual input, transcript preservation while switching providers, and that browser capture is blocked until explicit consent. No live microphone or external speech-provider call was made.

## Known limitations

- This is a hackathon prototype, not a clinically validated product, medical device, or regulatory-compliant system. It must not be used to diagnose, prescribe, or manage real patient care.
- Use synthetic data only. Do not enter protected or identifiable health information.
- Prescription extraction is deterministic, catalog-limited, and may miss or misinterpret speech. Every suggestion requires clinician review; ambiguous and missing fields are left for review.
- Speech accuracy has not been clinically validated. Genuine English, Hindi, Kannada, and code-mixed audio testing requires microphone access and authorized provider credentials; automated speech tests use mocked responses only.
- Browser speech recognition may use browser-controlled external processing. Sarvam requires a server-side API key and clinician consent; audio is capped by the UI and is not persisted by MediScribe.
- Wispr Flow is supported only as an external desktop dictation workflow into the editable field. Direct API access is exclusive to approved organizations and was not verified for this hackathon project.
- Hospital administrator management screens are placeholders; real verification, affiliation administration, and audit review workflows are not implemented.
- No EHR interoperability, appointment scheduling, encryption-at-rest feature, production identity verification, or deployment hardening is provided.
