-- MediScribe AI SQLite Database Schema
-- Enforces foreign keys, explicit constraints, and append-only audit triggers.

PRAGMA foreign_keys = ON;

-- 1. Core user accounts
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT,
  role TEXT NOT NULL CHECK (role IN ('hospital_admin', 'doctor', 'patient')),
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 2. Registered hospitals and clinics
CREATE TABLE IF NOT EXISTS hospitals (
  id TEXT PRIMARY KEY,
  admin_user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  registration_number TEXT UNIQUE NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  phone TEXT,
  default_print_header TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 3. Controlled hospital administrator onboarding invitations
CREATE TABLE IF NOT EXISTS admin_invitations (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  hospital_id TEXT REFERENCES hospitals(id),
  token_hash TEXT UNIQUE NOT NULL,
  invited_by_user_id TEXT REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- 4. Doctor professional profiles
-- NOTE: verification_status reflects manual demonstration verification by a hospital admin,
-- not an external regulatory or medical council credential check.
CREATE TABLE IF NOT EXISTS doctor_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE NOT NULL REFERENCES users(id),
  medical_reg_number TEXT UNIQUE NOT NULL,
  specialization TEXT NOT NULL,
  qualification TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (verification_status IN ('pending', 'verified', 'rejected')),
  verified_by_user_id TEXT REFERENCES users(id),
  verified_at TEXT,
  print_preferences_json TEXT NOT NULL DEFAULT '{"paperSize":"A4","showHospitalHeader":true,"showDoctorRegNumber":true,"clinicPrinterNote":""}',
  speech_preferences_json TEXT NOT NULL DEFAULT '{"provider":"auto","language":"unknown","transcriptionMode":"codemix","providerConsents":{"browser":false,"sarvam":false}}'
);

-- 5. Many-to-many link allowing one doctor account across multiple hospitals
CREATE TABLE IF NOT EXISTS doctor_hospitals (
  id TEXT PRIMARY KEY,
  doctor_id TEXT NOT NULL REFERENCES doctor_profiles(id),
  hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  department TEXT,
  affiliation_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (affiliation_status IN ('pending', 'active', 'revoked')),
  joined_at TEXT NOT NULL,
  UNIQUE(doctor_id, hospital_id)
);

-- 6. Patient profiles (supports unclaimed doctor-created records & later account claiming)
CREATE TABLE IF NOT EXISTS patient_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT UNIQUE REFERENCES users(id),
  patient_code TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  date_of_birth TEXT NOT NULL,
  gender TEXT NOT NULL,
  blood_group TEXT,
  allergies_json TEXT NOT NULL DEFAULT '[]',
  chronic_conditions_json TEXT NOT NULL DEFAULT '[]',
  emergency_contact_name TEXT,
  emergency_contact_phone TEXT,
  primary_hospital_id TEXT REFERENCES hospitals(id),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  account_status TEXT NOT NULL DEFAULT 'unclaimed'
    CHECK (account_status IN ('unclaimed', 'active')),
  claim_code_hash TEXT,
  claim_code_expires_at TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 7. Clinical consultations
CREATE TABLE IF NOT EXISTS consultations (
  id TEXT PRIMARY KEY,
  hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  doctor_id TEXT NOT NULL REFERENCES doctor_profiles(id),
  patient_id TEXT NOT NULL REFERENCES patient_profiles(id),
  status TEXT NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  chief_complaint TEXT,
  clinical_notes TEXT,
  diagnosis TEXT,
  reported_allergies_json TEXT NOT NULL DEFAULT '[]',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 8. Administrative appointment bookings are separate from clinical encounters.
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  doctor_id TEXT NOT NULL REFERENCES doctor_profiles(id),
  patient_id TEXT NOT NULL REFERENCES patient_profiles(id),
  scheduled_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'cancelled', 'completed')),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 9. Searchable medicine reference database with traceable sources
CREATE TABLE IF NOT EXISTS medicines (
  id TEXT PRIMARY KEY,
  generic_name TEXT NOT NULL,
  brand_names_json TEXT NOT NULL DEFAULT '[]',
  active_ingredients TEXT NOT NULL,
  common_strengths_json TEXT NOT NULL DEFAULT '[]',
  dosage_form TEXT NOT NULL,
  side_effects TEXT NOT NULL,
  contraindications TEXT NOT NULL,
  warnings TEXT NOT NULL,
  keywords TEXT,
  source_name TEXT NOT NULL,
  source_url TEXT NOT NULL,
  verification_date TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Source-backed terminology is kept separate from the legacy clinical safety catalog.
-- These rows contain names and identifiers only; they do not imply safety metadata.
CREATE TABLE IF NOT EXISTS medicine_catalog_entries (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_record_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  preferred_name TEXT NOT NULL,
  term_type TEXT NOT NULL,
  language TEXT NOT NULL,
  region TEXT NOT NULL,
  source_url TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source_name, source_record_id)
);

CREATE TABLE IF NOT EXISTS medicine_catalog_terms (
  entry_id TEXT NOT NULL REFERENCES medicine_catalog_entries(id) ON DELETE CASCADE,
  term TEXT NOT NULL,
  term_kind TEXT NOT NULL CHECK (term_kind IN ('generic', 'brand', 'alias', 'preferred')),
  language TEXT NOT NULL,
  source_term_type TEXT NOT NULL,
  PRIMARY KEY(entry_id, term, term_kind, language)
);

CREATE TABLE IF NOT EXISTS medicine_catalog_identifiers (
  entry_id TEXT NOT NULL REFERENCES medicine_catalog_entries(id) ON DELETE CASCADE,
  identifier_system TEXT NOT NULL,
  identifier_value TEXT NOT NULL,
  relationship TEXT NOT NULL,
  PRIMARY KEY(entry_id, identifier_system, identifier_value, relationship)
);

CREATE TABLE IF NOT EXISTS medicine_catalog_formulations (
  entry_id TEXT NOT NULL REFERENCES medicine_catalog_entries(id) ON DELETE CASCADE,
  source_record_id TEXT NOT NULL,
  formulation_name TEXT NOT NULL,
  dosage_form TEXT,
  strength TEXT,
  PRIMARY KEY(entry_id, source_record_id)
);

CREATE TABLE IF NOT EXISTS medicine_catalog_imports (
  source_name TEXT PRIMARY KEY,
  source_version TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  term_count INTEGER NOT NULL,
  imported_at TEXT NOT NULL
);

-- 9. Prescriptions (drafts and doctor-approved records; raw audio is never stored)
CREATE TABLE IF NOT EXISTS prescriptions (
  id TEXT PRIMARY KEY,
  prescription_number TEXT UNIQUE NOT NULL,
  consultation_id TEXT NOT NULL REFERENCES consultations(id),
  hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  doctor_id TEXT NOT NULL REFERENCES doctor_profiles(id),
  patient_id TEXT NOT NULL REFERENCES patient_profiles(id),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'void')),
  speech_language TEXT NOT NULL DEFAULT 'en-IN',
  transcript_origin TEXT NOT NULL DEFAULT 'unknown',
  transcript_text TEXT,
  extraction_review_json TEXT NOT NULL DEFAULT '{}',
  clinical_extraction_json TEXT NOT NULL DEFAULT '{}',
  general_advice TEXT,
  follow_up_date TEXT,
  safety_warnings_acknowledged INTEGER NOT NULL DEFAULT 0,
  client_draft_id TEXT,
  last_autosaved_at TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(doctor_id, client_draft_id)
);

-- 10. Structured medicine line items inside a prescription
CREATE TABLE IF NOT EXISTS prescription_items (
  id TEXT PRIMARY KEY,
  prescription_id TEXT NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
  medicine_id TEXT REFERENCES medicines(id),
  medicine_name TEXT NOT NULL,
  strength TEXT,
  dosage TEXT,
  frequency TEXT,
  duration TEXT,
  instructions TEXT,
  review_status TEXT NOT NULL DEFAULT 'manual'
    CHECK (review_status IN ('manual', 'proposed', 'confirmed')),
  extraction_evidence_json TEXT NOT NULL DEFAULT '{}',
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- 11. Explicit patient consent for cross-hospital record access
CREATE TABLE IF NOT EXISTS patient_consents (
  id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES patient_profiles(id),
  granted_to_hospital_id TEXT NOT NULL REFERENCES hospitals(id),
  granted_to_doctor_id TEXT REFERENCES doctor_profiles(id),
  scope TEXT NOT NULL DEFAULT 'full_history'
    CHECK (scope IN ('full_history', 'prescriptions_only')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked')),
  granted_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

-- 12. Append-only application audit logs (no PHI stored in metadata)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT REFERENCES users(id),
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  hospital_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- Append-only application enforcement on audit_logs (not cryptographic immutability)
CREATE TRIGGER IF NOT EXISTS prevent_audit_log_update
BEFORE UPDATE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit logs are append-only and cannot be updated');
END;

CREATE TRIGGER IF NOT EXISTS prevent_audit_log_delete
BEFORE DELETE ON audit_logs
BEGIN
  SELECT RAISE(ABORT, 'Audit logs are append-only and cannot be deleted');
END;

-- Helpful lookup indexes
CREATE INDEX IF NOT EXISTS idx_doctor_hospitals_doctor ON doctor_hospitals(doctor_id);
CREATE INDEX IF NOT EXISTS idx_doctor_hospitals_hospital ON doctor_hospitals(hospital_id);
CREATE INDEX IF NOT EXISTS idx_patient_profiles_code ON patient_profiles(patient_code);
CREATE INDEX IF NOT EXISTS idx_consultations_patient ON consultations(patient_id);
CREATE INDEX IF NOT EXISTS idx_appointments_hospital_date ON appointments(hospital_id, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_appointments_doctor_date ON appointments(doctor_id, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions(patient_id);
CREATE INDEX IF NOT EXISTS idx_prescriptions_consultation ON prescriptions(consultation_id);
CREATE INDEX IF NOT EXISTS idx_consents_patient_hospital ON patient_consents(patient_id, granted_to_hospital_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_hospital ON audit_logs(hospital_id, created_at);
CREATE INDEX IF NOT EXISTS idx_medicine_catalog_name ON medicine_catalog_entries(preferred_name);
CREATE INDEX IF NOT EXISTS idx_medicine_catalog_region ON medicine_catalog_entries(region, language);
CREATE INDEX IF NOT EXISTS idx_medicine_catalog_terms_term ON medicine_catalog_terms(term);
