export const LEGALOS_SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. SESSION CONTEXT & SECURITY DEFINER RLS HELPERS (ZERO RECURSION)
-- ============================================================================

CREATE OR REPLACE FUNCTION app_mode() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('app.mode', true), ''), 'NONE');
$$;

CREATE OR REPLACE FUNCTION app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')::uuid;
$$;

-- ============================================================================
-- 2. GLOBAL IDENTITY & TENANT ENTITLEMENT TABLES
-- ============================================================================

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  full_name text NOT NULL,
  password_hash text NOT NULL,
  totp_secret_encrypted text,
  totp_enabled boolean NOT NULL DEFAULT false,
  last_login_totp_step bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS last_stepup_totp_step bigint;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

CREATE TABLE IF NOT EXISTS consumed_step_up_tokens (
  jti text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  purpose text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  tenant_type text NOT NULL CHECK (tenant_type IN ('LAW_FIRM', 'BUSINESS')),
  jurisdiction text NOT NULL DEFAULT 'NG',
  default_currency text NOT NULL DEFAULT 'NGN',
  wrapped_dek text NOT NULL,
  require_mfa_step_up boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenant_modules (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  module text NOT NULL CHECK (module IN ('PROPERTY', 'CONTRACTS', 'COMPLIANCE', 'LITIGATION')),
  enabled_by_user_id uuid REFERENCES users(id),
  enabled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, module)
);

CREATE TABLE IF NOT EXISTS tenant_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  staff_role text NOT NULL CHECK (
    staff_role IN (
      'MANAGING_PARTNER',
      'PARTNER',
      'LAWYER',
      'PARALEGAL',
      'COMPLIANCE_OFFICER',
      'FINANCE'
    )
  ),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  session_mode text NOT NULL CHECK (session_mode IN ('WORKSPACE', 'PORTAL')),
  token_hash text NOT NULL UNIQUE,
  replaced_by_hash text,
  revoked_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- 3. CORE MATTER GRAPH & ETHICAL WALLS
-- ============================================================================

CREATE TABLE IF NOT EXISTS matters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reference_code text NOT NULL,
  title text NOT NULL,
  module text NOT NULL CHECK (module IN ('PROPERTY', 'CONTRACTS', 'COMPLIANCE', 'LITIGATION')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('INTAKE', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED')),
  jurisdiction text NOT NULL DEFAULT 'NG',
  currency text NOT NULL DEFAULT 'NGN',
  description text,
  is_restricted boolean NOT NULL DEFAULT false,
  lead_lawyer_user_id uuid REFERENCES users(id),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, reference_code)
);

CREATE TABLE IF NOT EXISTS matter_team_members (
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (matter_id, user_id)
);

CREATE TABLE IF NOT EXISTS matter_ethical_walls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  excluded_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason text NOT NULL,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (matter_id, excluded_user_id)
);

CREATE TABLE IF NOT EXISTS matter_parties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  party_role text NOT NULL CHECK (
    party_role IN (
      'CLIENT',
      'BUYER',
      'SELLER',
      'AGENT',
      'SURVEYOR',
      'EXTERNAL_COUNSEL',
      'COUNTERPARTY',
      'REGULATOR'
    )
  ),
  organization_name text,
  phone_whatsapp text,
  encrypted_tax_or_reg_id text,
  portal_access_enabled boolean NOT NULL DEFAULT true,
  can_submit_quarantined_intake boolean NOT NULL DEFAULT false,
  invited_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (matter_id, user_id, party_role)
);

CREATE TABLE IF NOT EXISTS matter_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  target_matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  link_type text NOT NULL CHECK (
    link_type IN (
      'PROPERTY_TO_CONTRACTS',
      'CONTRACTS_TO_LITIGATION',
      'CONTRACTS_COMPLIANCE_SYNC',
      'COMPLIANCE_TO_PROPERTY'
    )
  ),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_matter_id, target_matter_id, link_type)
);

-- ============================================================================
-- 4. WORM DOCUMENT VAULT, AI QUARANTINE & PORTAL INTAKE DROPS
-- ============================================================================

CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  title text NOT NULL,
  category text NOT NULL DEFAULT 'OTHER',
  current_version_no integer NOT NULL DEFAULT 1,
  visibility_scope text NOT NULL DEFAULT 'INTERNAL_ONLY' CHECK (
    visibility_scope IN ('INTERNAL_ONLY', 'ALL_PORTAL_PARTIES', 'SELECTED_PARTY_ROLES')
  ),
  visible_to_party_roles text[] NOT NULL DEFAULT '{}'::text[],
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE RESTRICT,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  version_no integer NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL,
  byte_size integer NOT NULL CHECK (byte_size >= 0),
  sha256_hex char(64) NOT NULL,
  worm_storage_key text NOT NULL UNIQUE,
  parent_version_id uuid REFERENCES document_versions(id),
  uploaded_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);

CREATE OR REPLACE FUNCTION prevent_worm_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'WORM_VIOLATION: Preserved original document_versions rows are immutable and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_document_versions_worm ON document_versions;
CREATE TRIGGER trg_document_versions_worm
  BEFORE UPDATE OR DELETE ON document_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_worm_mutation();

CREATE TABLE IF NOT EXISTS ai_extractions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  document_version_id uuid NOT NULL REFERENCES document_versions(id) ON DELETE RESTRICT,
  provider_name text NOT NULL,
  zero_retention_verified boolean NOT NULL DEFAULT true,
  review_status text NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (
    review_status IN ('PENDING_REVIEW', 'VERIFIED', 'EDITED_AND_VERIFIED', 'REJECTED')
  ),
  proposed_classification text NOT NULL,
  proposed_summary text NOT NULL,
  proposed_parties jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_dates jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_reference_numbers jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_obligations jsonb NOT NULL DEFAULT '[]'::jsonb,
  duplicate_of_document_version_id uuid REFERENCES document_versions(id),
  confidence_score numeric(4,3) NOT NULL DEFAULT 0.850,
  source_citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved_payload jsonb,
  reviewed_by_user_id uuid REFERENCES users(id),
  reviewer_notes text,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS portal_intake_drops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  submitted_by_user_id uuid NOT NULL REFERENCES users(id),
  party_role text NOT NULL,
  title text NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL,
  byte_size integer NOT NULL,
  sha256_hex char(64) NOT NULL,
  quarantine_storage_key text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (purpose IN ('PAYMENT_RECEIPT', 'SURVEY_PLAN_SUBMISSION', 'KYC_DOCUMENT', 'OTHER')),
  linked_payment_stage_id uuid,
  notes text,
  status text NOT NULL DEFAULT 'QUARANTINED_PENDING_REVIEW' CHECK (
    status IN ('QUARANTINED_PENDING_REVIEW', 'PROMOTED_TO_VAULT', 'REJECTED')
  ),
  promoted_document_version_id uuid REFERENCES document_versions(id),
  reviewed_by_user_id uuid REFERENCES users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- 5. TASKS, OBLIGATIONS, MILESTONES & TIMELINE
-- ============================================================================

CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  title text NOT NULL,
  assignee_user_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'AWAITING_APPROVAL', 'COMPLETED')),
  due_date timestamptz,
  requires_partner_approval boolean NOT NULL DEFAULT false,
  approved_by_user_id uuid REFERENCES users(id),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS obligations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  source_ai_extraction_id uuid REFERENCES ai_extractions(id),
  title text NOT NULL,
  obligation_type text NOT NULL CHECK (
    obligation_type IN ('FILING', 'RENEWAL', 'PAYMENT_TERM', 'DELIVERABLE', 'CONSENT_EXPIRY', 'HEARING_DATE')
  ),
  due_date timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FULFILLED', 'OVERDUE', 'CANCELLED')),
  reminder_channels text[] NOT NULL DEFAULT ARRAY['EMAIL']::text[],
  evidence_document_version_id uuid REFERENCES document_versions(id),
  verified_human_origin boolean NOT NULL DEFAULT true CHECK (verified_human_origin = true),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text,
  sequence_order integer NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'VERIFIED')),
  due_date timestamptz,
  evidence_document_version_id uuid REFERENCES document_versions(id),
  verification_notes text,
  verified_by_user_id uuid REFERENCES users(id),
  verified_at timestamptz,
  visibility_scope text NOT NULL DEFAULT 'ALL_PORTAL_PARTIES' CHECK (
    visibility_scope IN ('INTERNAL_ONLY', 'ALL_PORTAL_PARTIES', 'SELECTED_PARTY_ROLES')
  ),
  visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT', 'BUYER', 'SELLER']::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS timeline_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  summary text NOT NULL,
  actor_label text NOT NULL,
  visibility_scope text NOT NULL DEFAULT 'INTERNAL_ONLY' CHECK (
    visibility_scope IN ('INTERNAL_ONLY', 'ALL_PORTAL_PARTIES', 'SELECTED_PARTY_ROLES')
  ),
  visible_to_party_roles text[] NOT NULL DEFAULT '{}'::text[],
  occurred_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- 6. MODULE 1: LEGALOS PROPERTY (CONVEYANCING, DUE DILIGENCE & PAYMENT STAGING)
-- ============================================================================

CREATE TABLE IF NOT EXISTS property_transactions (
  matter_id uuid PRIMARY KEY REFERENCES matters(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  property_address text NOT NULL,
  title_type text NOT NULL,
  title_reference_number text,
  survey_plan_number text,
  local_government_area text,
  state_or_region text NOT NULL DEFAULT 'Lagos',
  agreed_purchase_price_minor bigint NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'NGN',
  visibility_scope text NOT NULL DEFAULT 'ALL_PORTAL_PARTIES',
  visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT', 'BUYER', 'SELLER', 'AGENT', 'SURVEYOR']::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS due_diligence_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  code text NOT NULL,
  title text NOT NULL,
  category text NOT NULL CHECK (
    category IN (
      'TITLE_VERIFICATION',
      'OFFICIAL_SEARCH',
      'SURVEY_CHARTING',
      'GOVERNMENT_CONSENT',
      'CORPORATE_DUE_DILIGENCE',
      'EXECUTION_AND_PERFECTION'
    )
  ),
  authority_or_registry text NOT NULL,
  requires_evidence_document boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'IN_PROGRESS', 'ISSUE_FLAGGED', 'VERIFIED', 'WAIVED')
  ),
  findings_summary text,
  evidence_document_version_id uuid REFERENCES document_versions(id),
  verified_by_user_id uuid REFERENCES users(id),
  verified_at timestamptz,
  visibility_scope text NOT NULL DEFAULT 'SELECTED_PARTY_ROLES' CHECK (
    visibility_scope IN ('INTERNAL_ONLY', 'ALL_PORTAL_PARTIES', 'SELECTED_PARTY_ROLES')
  ),
  visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT', 'BUYER']::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payment_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  stage_name text NOT NULL,
  sequence_order integer NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL DEFAULT 'NGN',
  beneficiary_label text NOT NULL,
  encrypted_escrow_instructions text,
  prerequisite_milestone_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  status text NOT NULL DEFAULT 'LOCKED_PENDING_MILESTONES' CHECK (
    status IN ('LOCKED_PENDING_MILESTONES', 'READY_FOR_PAYMENT', 'PROOF_SUBMITTED', 'LAWYER_VERIFIED')
  ),
  receipt_document_version_id uuid REFERENCES document_versions(id),
  verified_by_user_id uuid REFERENCES users(id),
  verified_at timestamptz,
  visibility_scope text NOT NULL DEFAULT 'SELECTED_PARTY_ROLES' CHECK (
    visibility_scope IN ('INTERNAL_ONLY', 'ALL_PORTAL_PARTIES', 'SELECTED_PARTY_ROLES')
  ),
  visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT', 'BUYER', 'SELLER']::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- 7. TAMPER-EVIDENT HASH-CHAINED AUDIT LEDGER
-- ============================================================================

CREATE TABLE IF NOT EXISTS audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  seq_no bigint NOT NULL,
  prev_hash char(64) NOT NULL,
  entry_hash char(64) NOT NULL,
  matter_id uuid REFERENCES matters(id) ON DELETE RESTRICT,
  actor_user_id uuid REFERENCES users(id),
  actor_mode text NOT NULL CHECK (actor_mode IN ('WORKSPACE', 'PORTAL', 'SYSTEM')),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  evidence_sha256 char(64),
  canonical_payload_json text NOT NULL,
  occurred_at timestamptz NOT NULL,
  UNIQUE (tenant_id, seq_no)
);

CREATE OR REPLACE FUNCTION acquire_audit_chain_head(p_tenant_id uuid)
RETURNS TABLE(prev_seq bigint, prev_hash text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_seq bigint;
  v_hash text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('audit:' || p_tenant_id::text));
  SELECT ae.seq_no, ae.entry_hash
    INTO v_seq, v_hash
    FROM audit_events ae
   WHERE ae.tenant_id = p_tenant_id
   ORDER BY ae.seq_no DESC
   LIMIT 1;
  RETURN QUERY SELECT COALESCE(v_seq, 0::bigint), COALESCE(v_hash, repeat('0', 64));
END;
$$;

-- ============================================================================
-- 8. SECURITY DEFINER ACCESS PREDICATES & POSTGRESQL ROW-LEVEL SECURITY (RLS)
-- ============================================================================

CREATE OR REPLACE FUNCTION matter_tenant_id(p_matter_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT m.tenant_id FROM matters m WHERE m.id = p_matter_id;
$$;

CREATE OR REPLACE FUNCTION can_workspace_read_matter_row(
  p_tenant_id uuid,
  p_matter_id uuid,
  p_is_restricted boolean,
  p_created_by_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid := app_user_id();
  v_staff_role text;
BEGIN
  IF app_mode() <> 'WORKSPACE' OR p_tenant_id <> app_tenant_id() OR v_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT tm.staff_role INTO v_staff_role
  FROM tenant_members tm
  WHERE tm.tenant_id = p_tenant_id AND tm.user_id = v_user_id AND tm.is_active = true;

  IF v_staff_role IS NULL THEN
    RETURN false;
  END IF;

  -- Ethical wall is an absolute conflict-of-interest barrier (even for Partners)
  IF EXISTS (
    SELECT 1 FROM matter_ethical_walls ew
    WHERE ew.matter_id = p_matter_id AND ew.excluded_user_id = v_user_id
  ) THEN
    RETURN false;
  END IF;

  IF p_is_restricted = true THEN
    IF v_staff_role = 'MANAGING_PARTNER' OR p_created_by_user_id = v_user_id THEN
      RETURN true;
    END IF;
    RETURN EXISTS (
      SELECT 1 FROM matter_team_members mtm
      WHERE mtm.matter_id = p_matter_id AND mtm.user_id = v_user_id
    );
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION can_workspace_access_matter(p_tenant_id uuid, p_matter_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_is_restricted boolean;
  v_created_by uuid;
BEGIN
  IF app_mode() <> 'WORKSPACE' OR p_tenant_id <> app_tenant_id() OR app_user_id() IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.is_restricted, m.created_by_user_id
    INTO v_is_restricted, v_created_by
    FROM matters m
   WHERE m.id = p_matter_id AND m.tenant_id = p_tenant_id;

  IF v_is_restricted IS NULL THEN
    RETURN false;
  END IF;

  RETURN can_workspace_read_matter_row(p_tenant_id, p_matter_id, v_is_restricted, v_created_by);
END;
$$;

CREATE OR REPLACE FUNCTION can_portal_access_matter(p_matter_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT app_mode() = 'PORTAL'
    AND app_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM matter_parties mp
      WHERE mp.matter_id = p_matter_id
        AND mp.user_id = app_user_id()
        AND mp.portal_access_enabled = true
    );
$$;

CREATE OR REPLACE FUNCTION has_active_portal_membership(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM matter_parties mp
    WHERE mp.user_id = p_user_id
      AND mp.portal_access_enabled = true
  );
$$;

CREATE OR REPLACE FUNCTION can_portal_view_item(
  p_matter_id uuid,
  p_visibility_scope text,
  p_allowed_roles text[]
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT app_mode() = 'PORTAL'
    AND app_user_id() IS NOT NULL
    AND p_visibility_scope <> 'INTERNAL_ONLY'
    AND EXISTS (
      SELECT 1 FROM matter_parties mp
      WHERE mp.matter_id = p_matter_id
        AND mp.user_id = app_user_id()
        AND mp.portal_access_enabled = true
        AND (
          p_visibility_scope = 'ALL_PORTAL_PARTIES'
          OR mp.party_role = ANY(p_allowed_roles)
        )
    );
$$;

CREATE OR REPLACE FUNCTION can_portal_view_document_version(p_document_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM documents d
    WHERE d.id = p_document_id
      AND can_portal_view_item(d.matter_id, d.visibility_scope, d.visible_to_party_roles)
  );
$$;

CREATE OR REPLACE FUNCTION can_portal_submit_intake(p_matter_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT app_mode() = 'PORTAL'
    AND app_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM matter_parties mp
      WHERE mp.matter_id = p_matter_id
        AND mp.user_id = app_user_id()
        AND mp.portal_access_enabled = true
        AND mp.can_submit_quarantined_intake = true
    );
$$;

CREATE OR REPLACE FUNCTION are_stage_prerequisites_verified(
  p_matter_id uuid,
  p_milestone_ids uuid[]
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(array_length(p_milestone_ids, 1), 0) = 0
    OR (
      SELECT count(*)::int = array_length(p_milestone_ids, 1)
      FROM milestones m
      WHERE m.matter_id = p_matter_id
        AND m.id = ANY(p_milestone_ids)
        AND m.status = 'VERIFIED'
    );
$$;

-- Enable & Force RLS across every Matter/Tenant domain table
ALTER TABLE matters ENABLE ROW LEVEL SECURITY;
ALTER TABLE matters FORCE ROW LEVEL SECURITY;

ALTER TABLE matter_team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE matter_team_members FORCE ROW LEVEL SECURITY;

ALTER TABLE matter_ethical_walls ENABLE ROW LEVEL SECURITY;
ALTER TABLE matter_ethical_walls FORCE ROW LEVEL SECURITY;

ALTER TABLE matter_parties ENABLE ROW LEVEL SECURITY;
ALTER TABLE matter_parties FORCE ROW LEVEL SECURITY;

ALTER TABLE matter_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE matter_links FORCE ROW LEVEL SECURITY;

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;

ALTER TABLE document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_versions FORCE ROW LEVEL SECURITY;

ALTER TABLE ai_extractions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_extractions FORCE ROW LEVEL SECURITY;

ALTER TABLE portal_intake_drops ENABLE ROW LEVEL SECURITY;
ALTER TABLE portal_intake_drops FORCE ROW LEVEL SECURITY;

ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;

ALTER TABLE obligations ENABLE ROW LEVEL SECURITY;
ALTER TABLE obligations FORCE ROW LEVEL SECURITY;

ALTER TABLE milestones ENABLE ROW LEVEL SECURITY;
ALTER TABLE milestones FORCE ROW LEVEL SECURITY;

ALTER TABLE timeline_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE timeline_events FORCE ROW LEVEL SECURITY;

ALTER TABLE property_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_transactions FORCE ROW LEVEL SECURITY;

ALTER TABLE due_diligence_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE due_diligence_items FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_stages FORCE ROW LEVEL SECURITY;

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;

-- Drop & recreate policies idempotently
DROP POLICY IF EXISTS matters_workspace_select ON matters;
CREATE POLICY matters_workspace_select ON matters
  FOR SELECT USING (
    can_workspace_read_matter_row(tenant_id, id, is_restricted, created_by_user_id)
    OR can_portal_access_matter(id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  );

DROP POLICY IF EXISTS matters_workspace_insert ON matters;
CREATE POLICY matters_workspace_insert ON matters
  FOR INSERT WITH CHECK (
    app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id()
  );

DROP POLICY IF EXISTS matters_workspace_update ON matters;
CREATE POLICY matters_workspace_update ON matters
  FOR UPDATE USING (can_workspace_read_matter_row(tenant_id, id, is_restricted, created_by_user_id))
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

DROP POLICY IF EXISTS matter_team_workspace_all ON matter_team_members;
CREATE POLICY matter_team_workspace_all ON matter_team_members
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS ethical_walls_workspace_all ON matter_ethical_walls;
CREATE POLICY ethical_walls_workspace_all ON matter_ethical_walls
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS matter_parties_select ON matter_parties;
CREATE POLICY matter_parties_select ON matter_parties
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'PORTAL' AND user_id = app_user_id() AND portal_access_enabled = true)
  );

DROP POLICY IF EXISTS matter_parties_write ON matter_parties;
CREATE POLICY matter_parties_write ON matter_parties
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS matter_parties_update ON matter_parties;
CREATE POLICY matter_parties_update ON matter_parties
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS matter_links_workspace_all ON matter_links;
CREATE POLICY matter_links_workspace_all ON matter_links
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, source_matter_id)
    AND can_workspace_access_matter(tenant_id, target_matter_id)
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, source_matter_id)
    AND can_workspace_access_matter(tenant_id, target_matter_id)
  );

DROP POLICY IF EXISTS documents_select ON documents;
CREATE POLICY documents_select ON documents
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS documents_write ON documents;
CREATE POLICY documents_write ON documents
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS documents_update ON documents;
CREATE POLICY documents_update ON documents
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS document_versions_select ON document_versions;
CREATE POLICY document_versions_select ON document_versions
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_document_version(document_id)
  );

DROP POLICY IF EXISTS document_versions_insert ON document_versions;
CREATE POLICY document_versions_insert ON document_versions
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS ai_extractions_workspace_only ON ai_extractions;
CREATE POLICY ai_extractions_workspace_only ON ai_extractions
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS portal_intake_select ON portal_intake_drops;
CREATE POLICY portal_intake_select ON portal_intake_drops
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'PORTAL' AND submitted_by_user_id = app_user_id())
  );

DROP POLICY IF EXISTS portal_intake_insert ON portal_intake_drops;
CREATE POLICY portal_intake_insert ON portal_intake_drops
  FOR INSERT WITH CHECK (
    (app_mode() = 'PORTAL' AND submitted_by_user_id = app_user_id() AND can_portal_submit_intake(matter_id))
    OR can_workspace_access_matter(tenant_id, matter_id)
  );

DROP POLICY IF EXISTS portal_intake_update ON portal_intake_drops;
CREATE POLICY portal_intake_update ON portal_intake_drops
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS tasks_workspace_only ON tasks;
CREATE POLICY tasks_workspace_only ON tasks
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS obligations_workspace_only ON obligations;
CREATE POLICY obligations_workspace_only ON obligations
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  );

DROP POLICY IF EXISTS milestones_select ON milestones;
CREATE POLICY milestones_select ON milestones
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS milestones_write ON milestones;
CREATE POLICY milestones_write ON milestones
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS milestones_update ON milestones;
CREATE POLICY milestones_update ON milestones
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS timeline_select ON timeline_events;
CREATE POLICY timeline_select ON timeline_events
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS timeline_insert ON timeline_events;
CREATE POLICY timeline_insert ON timeline_events
  FOR INSERT WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (
      app_mode() = 'PORTAL'
      AND can_portal_access_matter(matter_id)
      AND tenant_id = matter_tenant_id(matter_id)
    )
  );

DROP POLICY IF EXISTS property_tx_select ON property_transactions;
CREATE POLICY property_tx_select ON property_transactions
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS property_tx_write ON property_transactions;
CREATE POLICY property_tx_write ON property_transactions
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS property_tx_update ON property_transactions;
CREATE POLICY property_tx_update ON property_transactions
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS due_diligence_select ON due_diligence_items;
CREATE POLICY due_diligence_select ON due_diligence_items
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS due_diligence_write ON due_diligence_items;
CREATE POLICY due_diligence_write ON due_diligence_items
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS due_diligence_update ON due_diligence_items;
CREATE POLICY due_diligence_update ON due_diligence_items
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS payment_stages_select ON payment_stages;
CREATE POLICY payment_stages_select ON payment_stages
  FOR SELECT USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR can_portal_view_item(matter_id, visibility_scope, visible_to_party_roles)
  );

DROP POLICY IF EXISTS payment_stages_write ON payment_stages;
CREATE POLICY payment_stages_write ON payment_stages
  FOR INSERT WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS payment_stages_update ON payment_stages;
CREATE POLICY payment_stages_update ON payment_stages
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS audit_events_select ON audit_events;
CREATE POLICY audit_events_select ON audit_events
  FOR SELECT USING (
    app_mode() IN ('WORKSPACE', 'BOOTSTRAP', 'SYSTEM') AND tenant_id = app_tenant_id()
  );

DROP POLICY IF EXISTS audit_events_insert ON audit_events;
CREATE POLICY audit_events_insert ON audit_events
  FOR INSERT WITH CHECK (
    (app_mode() IN ('WORKSPACE', 'BOOTSTRAP', 'SYSTEM') AND tenant_id = app_tenant_id())
    OR (
      app_mode() = 'PORTAL'
      AND matter_id IS NOT NULL
      AND can_portal_access_matter(matter_id)
      AND tenant_id = matter_tenant_id(matter_id)
    )
  );
`;

/**
 * Creates (or re-keys) the non-superuser application role. The password comes
 * from LEGALOS_APP_DB_PASSWORD; the development default is only allowed outside
 * production (see runMigrations).
 */
export function buildAppRoleGrantsSql(appRolePassword: string): string {
  const quoted = `'${appRolePassword.replace(/'/g, "''")}'`;
  return `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'legalos_app') THEN
    EXECUTE format('CREATE ROLE legalos_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', ${quoted});
  ELSE
    EXECUTE format('ALTER ROLE legalos_app WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', ${quoted});
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO legalos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO legalos_app;
-- WORM & Audit Ledger privilege hardening: app role CANNOT update or delete audit events or document versions
REVOKE UPDATE, DELETE ON audit_events FROM legalos_app;
REVOKE UPDATE, DELETE ON document_versions FROM legalos_app;
-- Ethical walls can be added, never silently removed by the application
REVOKE DELETE ON matter_ethical_walls FROM legalos_app;
-- Fee ledger rows are never deleted (write off instead); outbox rows are history
REVOKE DELETE ON fee_entries FROM legalos_app;
REVOKE DELETE ON reminder_outbox FROM legalos_app;
-- Contracts are terminated, never deleted; templates are deactivated
REVOKE DELETE ON contracts FROM legalos_app;
REVOKE DELETE ON contract_templates FROM legalos_app;
-- Announcements are withdrawn, never deleted
REVOKE DELETE ON platform_announcements FROM legalos_app;
-- Court records are history: cases are concluded and dates vacated, never deleted
REVOKE DELETE ON court_cases FROM legalos_app;
REVOKE DELETE ON court_hearings FROM legalos_app;
-- Client money: entries are reversed, never deleted; reconciliations are signed off and frozen
REVOKE DELETE ON client_money_entries FROM legalos_app;
REVOKE DELETE ON client_bank_accounts FROM legalos_app;
REVOKE UPDATE, DELETE ON client_money_reconciliations FROM legalos_app;
-- Fee notes are cancelled, never deleted; payments are reversed, never edited
REVOKE DELETE ON fee_notes FROM legalos_app;
REVOKE DELETE ON fee_note_lines FROM legalos_app;
REVOKE UPDATE, DELETE ON fee_note_payments FROM legalos_app;
REVOKE DELETE ON fee_note_paystack_attempts FROM legalos_app;
REVOKE DELETE ON fee_note_payment_notices FROM legalos_app;
-- Evidence: certificates are withdrawn and bundles finalised, never deleted
REVOKE DELETE ON evidence_certificates FROM legalos_app;
REVOKE DELETE ON court_bundles FROM legalos_app;
-- Completion steps are reset to PENDING, never deleted
REVOKE DELETE ON property_completion_steps FROM legalos_app;
REVOKE DELETE ON property_completions FROM legalos_app;
-- CAC registers keep their history; filings are marked not needed, never deleted
REVOKE DELETE ON cac_entities FROM legalos_app;
REVOKE DELETE ON cac_people FROM legalos_app;
REVOKE DELETE ON cac_filings FROM legalos_app;
-- Client updates: what was sent stays as sent
REVOKE UPDATE, DELETE ON client_updates FROM legalos_app;
REVOKE DELETE ON client_update_deliveries FROM legalos_app;
REVOKE DELETE ON whatsapp_contacts FROM legalos_app;
-- Compliance records are kept
REVOKE DELETE ON conflict_checks FROM legalos_app;
REVOKE UPDATE, DELETE ON conflict_check_hits FROM legalos_app;
REVOKE DELETE ON cdd_records FROM legalos_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO legalos_app;
`;
}

export const DEV_APP_ROLE_PASSWORD = 'legalos_dev_password';

/** @deprecated use buildAppRoleGrantsSql */
export const LEGALOS_APP_ROLE_GRANTS_SQL = buildAppRoleGrantsSql(DEV_APP_ROLE_PASSWORD);

/**
 * Obligation & deadline engine (durable reminder outbox) and fee ledger.
 * Runs after LEGALOS_SCHEMA_SQL and before the role grants.
 */
export const LEGALOS_ENGINE_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_e164 text;

ALTER TABLE obligations ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS responsible_user_id uuid REFERENCES users(id);
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS reminder_offsets_days integer[] NOT NULL DEFAULT ARRAY[30, 7, 1];
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS fulfilled_at timestamptz;
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS fulfilled_by_user_id uuid REFERENCES users(id);
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS fulfilment_evidence_version_id uuid REFERENCES document_versions(id);
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS status_note text;
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS obligations_status_due_idx ON obligations (status, due_date);

CREATE TABLE IF NOT EXISTS reminder_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  obligation_id uuid NOT NULL REFERENCES obligations(id) ON DELETE CASCADE,
  channel text NOT NULL CHECK (channel IN ('EMAIL', 'SMS', 'WHATSAPP')),
  kind text NOT NULL CHECK (kind IN ('UPCOMING', 'OVERDUE')),
  offset_days integer,
  recipient_user_id uuid NOT NULL REFERENCES users(id),
  recipient_address text,
  subject text NOT NULL,
  body text NOT NULL,
  scheduled_for timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED', 'CANCELLED')
  ),
  attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error text,
  provider_message_id text,
  sent_at timestamptz,
  dedupe_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reminder_outbox_due_idx ON reminder_outbox (status, scheduled_for);
CREATE INDEX IF NOT EXISTS reminder_outbox_obligation_idx ON reminder_outbox (obligation_id);

ALTER TABLE reminder_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS reminder_outbox_workspace ON reminder_outbox;
CREATE POLICY reminder_outbox_workspace ON reminder_outbox
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  );

CREATE TABLE IF NOT EXISTS fee_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  entry_type text NOT NULL CHECK (entry_type IN ('TIME', 'FIXED_FEE', 'DISBURSEMENT')),
  description text NOT NULL,
  work_date date NOT NULL,
  minutes integer CHECK (minutes IS NULL OR minutes > 0),
  hourly_rate_minor bigint CHECK (hourly_rate_minor IS NULL OR hourly_rate_minor >= 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL,
  billable boolean NOT NULL DEFAULT true,
  receipt_document_version_id uuid REFERENCES document_versions(id),
  status text NOT NULL DEFAULT 'UNBILLED' CHECK (status IN ('UNBILLED', 'INVOICED', 'PAID', 'WRITTEN_OFF')),
  invoice_reference text,
  status_note text,
  recorded_by_user_id uuid NOT NULL REFERENCES users(id),
  status_changed_by_user_id uuid REFERENCES users(id),
  status_changed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((entry_type = 'TIME') = (minutes IS NOT NULL AND hourly_rate_minor IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS fee_entries_matter_idx ON fee_entries (matter_id, status);

ALTER TABLE fee_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_entries_workspace ON fee_entries;
CREATE POLICY fee_entries_workspace ON fee_entries
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

-- Fee amounts are a ledger: once recorded only status fields may change.
CREATE OR REPLACE FUNCTION fee_entries_guard_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
     OR NEW.entry_type IS DISTINCT FROM OLD.entry_type
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.minutes IS DISTINCT FROM OLD.minutes
     OR NEW.hourly_rate_minor IS DISTINCT FROM OLD.hourly_rate_minor
     OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.recorded_by_user_id IS DISTINCT FROM OLD.recorded_by_user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'FEE_ENTRY_IMMUTABLE: only status fields of a fee entry can change';
  END IF;
  IF OLD.status IN ('PAID', 'WRITTEN_OFF') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'FEE_ENTRY_FINAL: % entries cannot change status', OLD.status;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS fee_entries_guard_update ON fee_entries;
CREATE TRIGGER fee_entries_guard_update BEFORE UPDATE ON fee_entries
  FOR EACH ROW EXECUTE FUNCTION fee_entries_guard_update();

-- ---------------------------------------------------------------------------
-- System sweep functions. They run across tenants on purpose (the reminder
-- worker has no user session) and touch only obligations / reminder_outbox.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION legalos_mark_overdue_obligations(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  -- Background workers only: never from inside a signed-in request.
  IF app_mode() <> 'NONE' THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  WITH flipped AS (
    UPDATE obligations o
       SET status = 'OVERDUE', updated_at = p_now
     WHERE o.status = 'ACTIVE' AND o.due_date < p_now
    RETURNING o.id, o.tenant_id, o.matter_id, o.title, o.due_date, o.reminder_channels,
              COALESCE(o.responsible_user_id, o.created_by_user_id) AS recipient_id
  ),
  cancelled AS (
    UPDATE reminder_outbox r
       SET status = 'CANCELLED', last_error = 'SUPERSEDED_BY_OVERDUE_NOTICE'
      FROM flipped f
     WHERE r.obligation_id = f.id AND r.status = 'PENDING' AND r.kind = 'UPCOMING'
    RETURNING r.id
  ),
  queued AS (
    INSERT INTO reminder_outbox (
      tenant_id, matter_id, obligation_id, channel, kind, offset_days,
      recipient_user_id, recipient_address, subject, body, scheduled_for,
      status, last_error, dedupe_key
    )
    SELECT f.tenant_id, f.matter_id, f.id, ch, 'OVERDUE', NULL,
           f.recipient_id, addr.value,
           'OVERDUE: ' || f.title || ' [' || m.reference_code || ']',
           'LegalOS: "' || f.title || '" on matter ' || m.reference_code || ' was due '
             || to_char(f.due_date AT TIME ZONE 'Africa/Lagos', 'DD Mon YYYY')
             || ' and is now overdue. Mark it fulfilled or reschedule it in LegalOS.',
           p_now,
           CASE WHEN addr.value IS NULL THEN 'SKIPPED' ELSE 'PENDING' END,
           CASE WHEN addr.value IS NULL THEN 'NO_PHONE_ON_FILE' ELSE NULL END,
           f.id::text || ':OVERDUE:' || ch || ':' || extract(epoch FROM f.due_date)::bigint::text
      FROM flipped f
      JOIN users u ON u.id = f.recipient_id
      JOIN matters m ON m.id = f.matter_id
      CROSS JOIN LATERAL unnest(f.reminder_channels) AS ch
      CROSS JOIN LATERAL (
        SELECT CASE WHEN ch = 'EMAIL' THEN u.email ELSE u.phone_e164 END AS value
      ) addr
    ON CONFLICT (dedupe_key) DO NOTHING
    RETURNING id
  )
  SELECT count(*) INTO v_count FROM flipped;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION legalos_claim_due_reminders(
  p_now timestamptz,
  p_limit integer,
  p_lease_seconds integer
)
RETURNS SETOF reminder_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Background workers only: never from inside a signed-in request.
  IF app_mode() <> 'NONE' THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Never deliver to someone who has since lost access, or for a closed obligation.
  UPDATE reminder_outbox r
     SET status = 'CANCELLED', last_error = 'RECIPIENT_OR_OBLIGATION_NO_LONGER_ELIGIBLE'
   WHERE r.status = 'PENDING'
     AND r.scheduled_for <= p_now
     AND (
       NOT EXISTS (
         SELECT 1 FROM tenant_members tm
          WHERE tm.tenant_id = r.tenant_id AND tm.user_id = r.recipient_user_id AND tm.is_active
       )
       OR EXISTS (
         SELECT 1 FROM matter_ethical_walls w
          WHERE w.matter_id = r.matter_id AND w.excluded_user_id = r.recipient_user_id
       )
       OR EXISTS (
         SELECT 1 FROM obligations o
          WHERE o.id = r.obligation_id AND o.status IN ('FULFILLED', 'CANCELLED')
       )
     );

  RETURN QUERY
  UPDATE reminder_outbox r
     SET status = 'SENDING',
         attempts = r.attempts + 1,
         locked_until = p_now + make_interval(secs => p_lease_seconds)
   WHERE r.id IN (
     SELECT c.id FROM reminder_outbox c
      WHERE (c.status = 'PENDING' AND c.scheduled_for <= p_now)
         OR (c.status = 'SENDING' AND c.locked_until < p_now)
      ORDER BY c.scheduled_for
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
   )
  RETURNING r.*;
END;
$$;

CREATE OR REPLACE FUNCTION legalos_complete_reminder(
  p_id uuid,
  p_ok boolean,
  p_provider_message_id text,
  p_error text,
  p_max_attempts integer,
  p_retry_at timestamptz
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  -- Background workers only: never from inside a signed-in request.
  IF app_mode() <> 'NONE' THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE reminder_outbox r
     SET status = CASE
                    WHEN p_ok THEN 'SENT'
                    WHEN r.attempts >= p_max_attempts THEN 'FAILED'
                    ELSE 'PENDING'
                  END,
         sent_at = CASE WHEN p_ok THEN now() ELSE r.sent_at END,
         provider_message_id = COALESCE(p_provider_message_id, r.provider_message_id),
         last_error = CASE WHEN p_ok THEN NULL ELSE left(p_error, 500) END,
         scheduled_for = CASE WHEN p_ok THEN r.scheduled_for ELSE p_retry_at END,
         locked_until = NULL
   WHERE r.id = p_id AND r.status = 'SENDING'
  RETURNING r.status INTO v_status;
  RETURN v_status;
END;
$$;
`;

/**
 * Contracts module: firm templates and the contracts register.
 * SYSTEM mode (tenant-bound, no user) is used only by the contract lifecycle
 * worker for expiry and auto-renewal.
 */
export const LEGALOS_CONTRACTS_SQL = `
CREATE TABLE IF NOT EXISTS contract_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL,
  contract_type text NOT NULL,
  description text,
  body text NOT NULL,
  placeholders text[] NOT NULL DEFAULT '{}'::text[],
  version integer NOT NULL DEFAULT 1,
  supersedes_template_id uuid REFERENCES contract_templates(id),
  is_active boolean NOT NULL DEFAULT true,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contract_templates_tenant_idx ON contract_templates (tenant_id, is_active);

ALTER TABLE contract_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE contract_templates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS contract_templates_tenant ON contract_templates;
CREATE POLICY contract_templates_tenant ON contract_templates
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

CREATE TABLE IF NOT EXISTS contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  title text NOT NULL,
  contract_type text NOT NULL,
  counterparty_name text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'EXPIRED', 'TERMINATED')),
  template_id uuid REFERENCES contract_templates(id),
  document_id uuid REFERENCES documents(id),
  owner_user_id uuid NOT NULL REFERENCES users(id),
  effective_date date,
  expiry_date date,
  auto_renews boolean NOT NULL DEFAULT false,
  renewal_term_months integer CHECK (renewal_term_months IS NULL OR renewal_term_months BETWEEN 1 AND 120),
  notice_period_days integer CHECK (notice_period_days IS NULL OR notice_period_days BETWEEN 0 AND 730),
  renewal_count integer NOT NULL DEFAULT 0,
  contract_value_minor bigint CHECK (contract_value_minor IS NULL OR contract_value_minor >= 0),
  currency text NOT NULL,
  governing_law text,
  alert_offsets_days integer[] NOT NULL DEFAULT ARRAY[90, 30, 7],
  key_terms_status text NOT NULL DEFAULT 'NONE' CHECK (
    key_terms_status IN ('NONE', 'PENDING_REVIEW', 'VERIFIED', 'EDITED_AND_VERIFIED', 'REJECTED')
  ),
  proposed_key_terms jsonb,
  verified_key_terms jsonb,
  key_terms_reviewed_by_user_id uuid REFERENCES users(id),
  key_terms_reviewed_at timestamptz,
  expiry_obligation_id uuid REFERENCES obligations(id),
  notice_obligation_id uuid REFERENCES obligations(id),
  status_note text,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expiry_date IS NULL OR effective_date IS NULL OR expiry_date >= effective_date)
);
CREATE INDEX IF NOT EXISTS contracts_register_idx ON contracts (tenant_id, status, expiry_date);
CREATE INDEX IF NOT EXISTS contracts_matter_idx ON contracts (matter_id);

ALTER TABLE contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE contracts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS contracts_workspace ON contracts;
CREATE POLICY contracts_workspace ON contracts
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  );
`;

// ============================================================================
// PLATFORM ADMINISTRATION
// Platform administrators manage workspaces as a whole. They never read matter
// contents: the only cross-workspace read is the summary function below, which
// returns counts and dates, and only inside a PLATFORM session.
// ============================================================================
export const LEGALOS_PLATFORM_SQL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_platform_admin boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS suspended_at timestamptz;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS suspended_reason text;

ALTER TABLE refresh_tokens DROP CONSTRAINT IF EXISTS refresh_tokens_session_mode_check;
ALTER TABLE refresh_tokens ADD CONSTRAINT refresh_tokens_session_mode_check
  CHECK (session_mode IN ('WORKSPACE', 'PORTAL', 'PLATFORM'));

CREATE OR REPLACE FUNCTION platform_workspace_overview()
RETURNS TABLE(
  tenant_id uuid,
  name text,
  tenant_type text,
  jurisdiction text,
  created_at timestamptz,
  suspended_at timestamptz,
  suspended_reason text,
  active_staff integer,
  matter_count integer,
  open_obligations integer,
  last_activity_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF app_mode() IS DISTINCT FROM 'PLATFORM' THEN
    RAISE EXCEPTION 'platform_workspace_overview requires a platform session';
  END IF;
  RETURN QUERY
    SELECT t.id, t.name, t.tenant_type, t.jurisdiction, t.created_at, t.suspended_at, t.suspended_reason,
           (SELECT count(*)::int FROM tenant_members tm WHERE tm.tenant_id = t.id AND tm.is_active),
           (SELECT count(*)::int FROM matters m WHERE m.tenant_id = t.id),
           (SELECT count(*)::int FROM obligations o WHERE o.tenant_id = t.id AND o.status IN ('ACTIVE', 'OVERDUE')),
           (SELECT max(ae.occurred_at) FROM audit_events ae WHERE ae.tenant_id = t.id)
      FROM tenants t
     ORDER BY t.created_at DESC;
END;
$$;
`;

// ============================================================================
// ACCOUNT RECOVERY & PLATFORM ANNOUNCEMENTS
// Password reset tokens are stored only as SHA-256 hashes, single use and
// short-lived. Announcements are platform-wide notices (no tenant data); the
// only cross-workspace read is the recipient function below, which returns
// names and emails of active staff or portal clients, and only inside a
// PLATFORM session.
// ============================================================================
export const LEGALOS_ACCOUNT_SQL = `
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  requested_ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 120),
  body text NOT NULL CHECK (char_length(body) BETWEEN 10 AND 2000),
  audience text NOT NULL CHECK (audience IN ('ALL', 'STAFF', 'CLIENTS')),
  send_email boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENDING', 'SENT', 'WITHDRAWN')),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  emailed_count integer NOT NULL DEFAULT 0,
  email_failed_count integer NOT NULL DEFAULT 0,
  delivery_cursor uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  withdrawn_at timestamptz,
  withdrawn_by_user_id uuid REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS platform_announcements_created_idx ON platform_announcements (created_at DESC);

CREATE TABLE IF NOT EXISTS platform_announcement_dismissals (
  announcement_id uuid NOT NULL REFERENCES platform_announcements(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (announcement_id, user_id)
);

-- Recipients of an announcement, in user id order, after p_after (paging).
CREATE OR REPLACE FUNCTION platform_announcement_recipients(p_audience text, p_after uuid, p_limit integer)
RETURNS TABLE(user_id uuid, email text, full_name text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF app_mode() IS DISTINCT FROM 'PLATFORM' THEN
    RAISE EXCEPTION 'platform_announcement_recipients requires a platform session';
  END IF;
  RETURN QUERY
    SELECT u.id, u.email, u.full_name
      FROM users u
     WHERE (p_after IS NULL OR u.id > p_after)
       AND (
         (p_audience IN ('ALL', 'STAFF') AND EXISTS (
            SELECT 1 FROM tenant_members tm JOIN tenants t ON t.id = tm.tenant_id
             WHERE tm.user_id = u.id AND tm.is_active AND t.suspended_at IS NULL))
         OR
         (p_audience IN ('ALL', 'CLIENTS') AND EXISTS (
            SELECT 1 FROM matter_parties mp JOIN tenants t ON t.id = mp.tenant_id
             WHERE mp.user_id = u.id AND mp.portal_access_enabled AND t.suspended_at IS NULL))
       )
     ORDER BY u.id
     LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END;
$$;

CREATE OR REPLACE FUNCTION platform_announcement_audience_counts()
RETURNS TABLE(staff integer, clients integer, everyone integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF app_mode() IS DISTINCT FROM 'PLATFORM' THEN
    RAISE EXCEPTION 'platform_announcement_audience_counts requires a platform session';
  END IF;
  RETURN QUERY
    WITH s AS (
      SELECT DISTINCT tm.user_id FROM tenant_members tm JOIN tenants t ON t.id = tm.tenant_id
       WHERE tm.is_active AND t.suspended_at IS NULL
    ), c AS (
      SELECT DISTINCT mp.user_id FROM matter_parties mp JOIN tenants t ON t.id = mp.tenant_id
       WHERE mp.portal_access_enabled AND t.suspended_at IS NULL
    )
    SELECT (SELECT count(*)::int FROM s), (SELECT count(*)::int FROM c),
           (SELECT count(*)::int FROM (SELECT user_id FROM s UNION SELECT user_id FROM c) x);
END;
$$;
`;

// ============================================================================
// COURT DIARY & LITIGATION DEADLINES
// Cases sit on a matter; hearings form a chain (each adjournment links to the
// next date). Litigation deadlines are ordinary obligations tagged with the
// court rule they came from, so they share reminders and the firm register.
// ============================================================================
export const LEGALOS_COURT_SQL = `
CREATE TABLE IF NOT EXISTS court_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  court_code text NOT NULL CHECK (court_code IN ('LAGOS_HC','FHC','FCT_HC','STATE_HC','COA','SC','MAGISTRATE','OTHER')),
  court_name text NOT NULL CHECK (char_length(court_name) BETWEEN 3 AND 200),
  division text,
  suit_number text NOT NULL CHECK (char_length(suit_number) BETWEEN 2 AND 80),
  judge text,
  courtroom text,
  our_side text NOT NULL CHECK (our_side IN ('CLAIMANT','DEFENDANT','APPELLANT','RESPONDENT','APPLICANT','PROSECUTION','ACCUSED','OTHER')),
  other_side text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONCLUDED')),
  concluded_outcome text,
  concluded_at timestamptz,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (matter_id, suit_number)
);
CREATE INDEX IF NOT EXISTS court_cases_matter_idx ON court_cases (matter_id);

CREATE TABLE IF NOT EXISTS court_hearings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  case_id uuid NOT NULL REFERENCES court_cases(id) ON DELETE CASCADE,
  hearing_date date NOT NULL,
  hearing_time time,
  purpose text NOT NULL CHECK (purpose IN ('MENTION','PRE_TRIAL','MOTION','HEARING','TRIAL','CONTINUATION','ADOPTION','RULING','JUDGMENT','REPORT','OTHER')),
  appearing_user_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED','DONE','VACATED')),
  outcome text CHECK (outcome IS NULL OR outcome IN ('ADJOURNED','HELD','COURT_DID_NOT_SIT','RULING_DELIVERED','JUDGMENT_DELIVERED','STRUCK_OUT','SETTLED')),
  adjournment_reason text,
  counsel_note text,
  client_summary text,
  share_with_client boolean NOT NULL DEFAULT true,
  previous_hearing_id uuid REFERENCES court_hearings(id),
  next_hearing_id uuid REFERENCES court_hearings(id),
  obligation_id uuid REFERENCES obligations(id),
  recorded_by_user_id uuid REFERENCES users(id),
  recorded_at timestamptz,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'DONE') = (outcome IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS court_hearings_diary_idx ON court_hearings (tenant_id, hearing_date);
CREATE INDEX IF NOT EXISTS court_hearings_case_idx ON court_hearings (case_id, hearing_date);
-- One open date per case at a time: recording an outcome closes the old one first.
CREATE UNIQUE INDEX IF NOT EXISTS court_hearings_one_open_idx ON court_hearings (case_id) WHERE status = 'SCHEDULED';

ALTER TABLE obligations ADD COLUMN IF NOT EXISTS court_case_id uuid REFERENCES court_cases(id);
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS court_rule_id text;
ALTER TABLE obligations ADD COLUMN IF NOT EXISTS court_rule_start_date date;

CREATE TABLE IF NOT EXISTS court_rule_settings (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rule_id text NOT NULL,
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 3650),
  note text,
  confirmed_by_user_id uuid NOT NULL REFERENCES users(id),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, rule_id)
);

CREATE TABLE IF NOT EXISTS court_non_working_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day date NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 3 AND 120),
  kind text NOT NULL CHECK (kind IN ('HOLIDAY','VACATION')),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, day, kind)
);

ALTER TABLE court_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_cases FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_cases_workspace ON court_cases;
CREATE POLICY court_cases_workspace ON court_cases
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS court_cases_portal ON court_cases;
CREATE POLICY court_cases_portal ON court_cases
  FOR SELECT USING (can_portal_view_item(matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT']));

ALTER TABLE court_hearings ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_hearings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_hearings_workspace ON court_hearings;
CREATE POLICY court_hearings_workspace ON court_hearings
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
-- Clients see the dates the firm shares, never the internal counsel note (the
-- portal API selects named columns; see PortalService).
DROP POLICY IF EXISTS court_hearings_portal ON court_hearings;
CREATE POLICY court_hearings_portal ON court_hearings
  FOR SELECT USING (
    share_with_client = true
    AND status <> 'VACATED'
    AND can_portal_view_item(matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT'])
  );

ALTER TABLE court_rule_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_rule_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_rule_settings_tenant ON court_rule_settings;
CREATE POLICY court_rule_settings_tenant ON court_rule_settings
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

ALTER TABLE court_non_working_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_non_working_days FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_non_working_days_tenant ON court_non_working_days;
CREATE POLICY court_non_working_days_tenant ON court_non_working_days
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());
`;

// ============================================================================
// FEE NOTES
// Numbered bills built from fee entries, with VAT, expected withholding tax,
// payments (manual, from client money, or Paystack) and an append-only
// payment ledger. Runs before the client money SQL, which links to it.
// ============================================================================
export const LEGALOS_FEE_NOTES_SQL = `
CREATE TABLE IF NOT EXISTS fee_note_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  prefix text NOT NULL DEFAULT 'FN/' CHECK (prefix ~ '^[A-Z0-9/-]{1,12}$'),
  seq_year integer NOT NULL DEFAULT 0,
  next_seq integer NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
  vat_registered boolean NOT NULL DEFAULT false,
  vat_rate_bp integer NOT NULL DEFAULT 750 CHECK (vat_rate_bp BETWEEN 0 AND 5000),
  tin text,
  wht_rate_bp integer NOT NULL DEFAULT 1000 CHECK (wht_rate_bp BETWEEN 0 AND 5000),
  default_due_days integer NOT NULL DEFAULT 14 CHECK (default_due_days BETWEEN 0 AND 120),
  payment_instructions text,
  scales jsonb NOT NULL DEFAULT '[]'::jsonb,
  paystack_secret_enc text,
  paystack_key_hint text,
  updated_by_user_id uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fee_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  number text NOT NULL,
  status text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED','PART_PAID','AWAITING_WHT_CREDIT','PAID','CANCELLED')),
  bill_to_name text NOT NULL CHECK (char_length(bill_to_name) BETWEEN 2 AND 200),
  bill_to_address text,
  bill_to_email text,
  bill_to_type text NOT NULL CHECK (bill_to_type IN ('INDIVIDUAL','COMPANY','GOVERNMENT')),
  issue_date date NOT NULL,
  due_date date NOT NULL CHECK (due_date >= issue_date),
  currency text NOT NULL,
  fees_minor bigint NOT NULL CHECK (fees_minor >= 0),
  disbursements_minor bigint NOT NULL CHECK (disbursements_minor >= 0),
  vat_rate_bp integer NOT NULL,
  vat_minor bigint NOT NULL CHECK (vat_minor >= 0),
  wht_rate_bp integer NOT NULL,
  wht_minor bigint NOT NULL CHECK (wht_minor >= 0 AND wht_minor <= fees_minor),
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  paid_cash_minor bigint NOT NULL DEFAULT 0 CHECK (paid_cash_minor >= 0),
  wht_credited_minor bigint NOT NULL DEFAULT 0 CHECK (wht_credited_minor >= 0 AND wht_credited_minor <= wht_minor),
  firm_name text NOT NULL,
  firm_tin text,
  payment_instructions text,
  notes text,
  share_with_client boolean NOT NULL DEFAULT true,
  issued_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  cancelled_reason text,
  cancelled_by_user_id uuid REFERENCES users(id),
  cancelled_at timestamptz,
  UNIQUE (tenant_id, number),
  CHECK (total_minor = fees_minor + disbursements_minor + vat_minor),
  CHECK (paid_cash_minor + wht_credited_minor <= total_minor),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL)),
  CHECK (status <> 'CANCELLED' OR (paid_cash_minor = 0 AND wht_credited_minor = 0))
);
CREATE INDEX IF NOT EXISTS fee_notes_matter_idx ON fee_notes (matter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS fee_notes_open_idx ON fee_notes (tenant_id, due_date) WHERE status IN ('ISSUED','PART_PAID','AWAITING_WHT_CREDIT');

-- Where clients pay: the firm's office bank accounts, copied onto each fee
-- note when it is issued so a later change never alters a note already sent.
ALTER TABLE fee_note_settings ADD COLUMN IF NOT EXISTS bank_accounts jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE fee_note_settings ADD COLUMN IF NOT EXISTS bank_accounts_changed_at timestamptz;
ALTER TABLE fee_notes ADD COLUMN IF NOT EXISTS pay_to jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS fee_note_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  fee_note_id uuid NOT NULL REFERENCES fee_notes(id) ON DELETE CASCADE,
  fee_entry_id uuid NOT NULL REFERENCES fee_entries(id),
  kind text NOT NULL CHECK (kind IN ('FEE','DISBURSEMENT')),
  description text NOT NULL,
  work_date date NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  active boolean NOT NULL DEFAULT true
);
-- A fee entry can be on only one live fee note.
CREATE UNIQUE INDEX IF NOT EXISTS fee_note_lines_entry_active_idx ON fee_note_lines (fee_entry_id) WHERE active;
CREATE INDEX IF NOT EXISTS fee_note_lines_note_idx ON fee_note_lines (fee_note_id);

CREATE TABLE IF NOT EXISTS fee_note_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  fee_note_id uuid NOT NULL REFERENCES fee_notes(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('BANK_TRANSFER','CHEQUE','CASH','POS','WHT_CREDIT_NOTE','CLIENT_ACCOUNT','PAYSTACK')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  received_on date NOT NULL,
  reference text NOT NULL,
  evidence_document_version_id uuid REFERENCES document_versions(id),
  client_money_entry_id uuid UNIQUE,
  paystack_reference text UNIQUE,
  reversal_of_id uuid UNIQUE REFERENCES fee_note_payments(id),
  reason text,
  recorded_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((method = 'CLIENT_ACCOUNT') = (client_money_entry_id IS NOT NULL) OR reversal_of_id IS NOT NULL),
  CHECK ((method = 'PAYSTACK') = (paystack_reference IS NOT NULL) OR reversal_of_id IS NOT NULL),
  CHECK (reversal_of_id IS NULL OR char_length(coalesce(reason, '')) >= 5),
  CHECK (recorded_by_user_id IS NOT NULL OR method = 'PAYSTACK')
);
CREATE INDEX IF NOT EXISTS fee_note_payments_note_idx ON fee_note_payments (fee_note_id);

CREATE TABLE IF NOT EXISTS fee_note_paystack_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  fee_note_id uuid NOT NULL REFERENCES fee_notes(id) ON DELETE CASCADE,
  reference text NOT NULL UNIQUE,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL,
  portal_user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'INITIALIZED' CHECK (status IN ('INITIALIZED','SUCCESS','FAILED')),
  paid_minor bigint,
  unapplied_minor bigint NOT NULL DEFAULT 0 CHECK (unapplied_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- The fee note itself is fixed once issued; only its payment position,
-- status and cancellation are recorded afterwards.
CREATE OR REPLACE FUNCTION fee_notes_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF (NEW.tenant_id, NEW.matter_id, NEW.number, NEW.bill_to_name, NEW.bill_to_address, NEW.bill_to_email,
      NEW.bill_to_type, NEW.issue_date, NEW.due_date, NEW.currency, NEW.fees_minor, NEW.disbursements_minor,
      NEW.vat_rate_bp, NEW.vat_minor, NEW.wht_rate_bp, NEW.wht_minor, NEW.total_minor, NEW.firm_name, NEW.firm_tin,
      NEW.payment_instructions, NEW.notes, NEW.issued_by_user_id, NEW.created_at, NEW.pay_to)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.matter_id, OLD.number, OLD.bill_to_name, OLD.bill_to_address, OLD.bill_to_email,
      OLD.bill_to_type, OLD.issue_date, OLD.due_date, OLD.currency, OLD.fees_minor, OLD.disbursements_minor,
      OLD.vat_rate_bp, OLD.vat_minor, OLD.wht_rate_bp, OLD.wht_minor, OLD.total_minor, OLD.firm_name, OLD.firm_tin,
      OLD.payment_instructions, OLD.notes, OLD.issued_by_user_id, OLD.created_at, OLD.pay_to) THEN
    RAISE EXCEPTION 'FEE_NOTE_IMMUTABLE: an issued fee note cannot be edited; cancel it and issue a new one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('PAID','CANCELLED') AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'FEE_NOTE_FINAL: a % fee note cannot change', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS fee_notes_guard_update_trg ON fee_notes;
CREATE TRIGGER fee_notes_guard_update_trg BEFORE UPDATE ON fee_notes
  FOR EACH ROW EXECUTE FUNCTION fee_notes_guard_update();

-- Lines are a snapshot; the only change is retiring them when a note is cancelled.
CREATE OR REPLACE FUNCTION fee_note_lines_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT (OLD.active AND NOT NEW.active)
     OR (NEW.fee_note_id, NEW.fee_entry_id, NEW.kind, NEW.description, NEW.work_date, NEW.amount_minor)
        IS DISTINCT FROM (OLD.fee_note_id, OLD.fee_entry_id, OLD.kind, OLD.description, OLD.work_date, OLD.amount_minor) THEN
    RAISE EXCEPTION 'FEE_NOTE_IMMUTABLE: fee note lines cannot be edited' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS fee_note_lines_guard_update_trg ON fee_note_lines;
CREATE TRIGGER fee_note_lines_guard_update_trg BEFORE UPDATE ON fee_note_lines
  FOR EACH ROW EXECUTE FUNCTION fee_note_lines_guard_update();

-- Paystack calls back with only a transaction reference. This maps it to the
-- firm so the webhook can switch into that firm's context; nothing else leaks.
CREATE OR REPLACE FUNCTION legalos_paystack_attempt_tenant(p_reference text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $fn$
  SELECT tenant_id FROM fee_note_paystack_attempts WHERE reference = p_reference
$fn$;
REVOKE ALL ON FUNCTION legalos_paystack_attempt_tenant(text) FROM PUBLIC;

ALTER TABLE fee_note_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_note_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_note_settings_tenant ON fee_note_settings;
CREATE POLICY fee_note_settings_tenant ON fee_note_settings
  FOR ALL USING (app_mode() IN ('WORKSPACE','SYSTEM') AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

ALTER TABLE fee_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_notes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_notes_workspace ON fee_notes;
CREATE POLICY fee_notes_workspace ON fee_notes
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  );
DROP POLICY IF EXISTS fee_notes_portal ON fee_notes;
CREATE POLICY fee_notes_portal ON fee_notes
  FOR SELECT USING (
    share_with_client = true
    AND status <> 'CANCELLED'
    AND can_portal_view_item(matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT'])
  );

ALTER TABLE fee_note_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_note_lines FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_note_lines_workspace ON fee_note_lines;
CREATE POLICY fee_note_lines_workspace ON fee_note_lines
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS fee_note_lines_portal ON fee_note_lines;
CREATE POLICY fee_note_lines_portal ON fee_note_lines
  FOR SELECT USING (app_mode() = 'PORTAL' AND EXISTS (SELECT 1 FROM fee_notes n WHERE n.id = fee_note_id));

ALTER TABLE fee_note_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_note_payments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_note_payments_workspace ON fee_note_payments;
CREATE POLICY fee_note_payments_workspace ON fee_note_payments
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id() AND method = 'PAYSTACK')
  );
DROP POLICY IF EXISTS fee_note_payments_portal ON fee_note_payments;
CREATE POLICY fee_note_payments_portal ON fee_note_payments
  FOR SELECT USING (app_mode() = 'PORTAL' AND EXISTS (SELECT 1 FROM fee_notes n WHERE n.id = fee_note_id));

ALTER TABLE fee_note_paystack_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_note_paystack_attempts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_note_paystack_attempts_policy ON fee_note_paystack_attempts;
CREATE POLICY fee_note_paystack_attempts_policy ON fee_note_paystack_attempts
  FOR ALL USING (
    can_workspace_access_matter(tenant_id, matter_id)
    OR (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  )
  WITH CHECK (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());

-- A client tells the firm they have paid by bank transfer. The firm checks
-- its statement and confirms (which records the payment) or rejects it.
CREATE TABLE IF NOT EXISTS fee_note_payment_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  fee_note_id uuid NOT NULL REFERENCES fee_notes(id) ON DELETE CASCADE,
  submitted_by_user_id uuid NOT NULL REFERENCES users(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  paid_on date NOT NULL,
  payer_name text NOT NULL CHECK (char_length(payer_name) BETWEEN 2 AND 200),
  bank_reference text,
  intake_drop_id uuid REFERENCES portal_intake_drops(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','REJECTED')),
  payment_id uuid UNIQUE REFERENCES fee_note_payments(id),
  decision_note text,
  decided_by_user_id uuid REFERENCES users(id),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'PENDING') = (decided_at IS NULL)),
  CHECK ((status = 'CONFIRMED') = (payment_id IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR char_length(coalesce(decision_note, '')) >= 5)
);
CREATE INDEX IF NOT EXISTS fee_note_payment_notices_note_idx ON fee_note_payment_notices (fee_note_id, created_at);
CREATE INDEX IF NOT EXISTS fee_note_payment_notices_pending_idx ON fee_note_payment_notices (tenant_id, created_at) WHERE status = 'PENDING';

-- What the client said is fixed; the firm only decides it, once.
CREATE OR REPLACE FUNCTION fee_note_payment_notices_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.status <> 'PENDING'
     OR (NEW.tenant_id, NEW.matter_id, NEW.fee_note_id, NEW.submitted_by_user_id, NEW.amount_minor, NEW.paid_on,
         NEW.payer_name, NEW.bank_reference, NEW.intake_drop_id, NEW.created_at)
        IS DISTINCT FROM
        (OLD.tenant_id, OLD.matter_id, OLD.fee_note_id, OLD.submitted_by_user_id, OLD.amount_minor, OLD.paid_on,
         OLD.payer_name, OLD.bank_reference, OLD.intake_drop_id, OLD.created_at) THEN
    RAISE EXCEPTION 'PAYMENT_NOTICE_FINAL: a payment notice is decided once and never edited'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS fee_note_payment_notices_guard_update_trg ON fee_note_payment_notices;
CREATE TRIGGER fee_note_payment_notices_guard_update_trg BEFORE UPDATE ON fee_note_payment_notices
  FOR EACH ROW EXECUTE FUNCTION fee_note_payment_notices_guard_update();

ALTER TABLE fee_note_payment_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE fee_note_payment_notices FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fee_note_payment_notices_workspace ON fee_note_payment_notices;
CREATE POLICY fee_note_payment_notices_workspace ON fee_note_payment_notices
  FOR SELECT USING (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS fee_note_payment_notices_workspace_decide ON fee_note_payment_notices;
CREATE POLICY fee_note_payment_notices_workspace_decide ON fee_note_payment_notices
  FOR UPDATE USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
-- The client sees and sends notices only for fee notes they can see (the
-- fee_notes portal policy applies inside the EXISTS), and only their own.
DROP POLICY IF EXISTS fee_note_payment_notices_portal ON fee_note_payment_notices;
CREATE POLICY fee_note_payment_notices_portal ON fee_note_payment_notices
  FOR SELECT USING (app_mode() = 'PORTAL' AND submitted_by_user_id = app_user_id());
DROP POLICY IF EXISTS fee_note_payment_notices_portal_insert ON fee_note_payment_notices;
CREATE POLICY fee_note_payment_notices_portal_insert ON fee_note_payment_notices
  FOR INSERT WITH CHECK (
    app_mode() = 'PORTAL'
    AND submitted_by_user_id = app_user_id()
    AND status = 'PENDING'
    AND EXISTS (
      SELECT 1 FROM fee_notes n
       WHERE n.id = fee_note_payment_notices.fee_note_id
         AND n.matter_id = fee_note_payment_notices.matter_id
         AND n.tenant_id = fee_note_payment_notices.tenant_id
         AND n.status IN ('ISSUED','PART_PAID','AWAITING_WHT_CREDIT')
    )
  );

-- A Paystack payment completing a fee note marks its fee entries paid.
DROP POLICY IF EXISTS fee_entries_system_select ON fee_entries;
CREATE POLICY fee_entries_system_select ON fee_entries
  FOR SELECT USING (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());
DROP POLICY IF EXISTS fee_entries_system_settle ON fee_entries;
CREATE POLICY fee_entries_system_settle ON fee_entries
  FOR UPDATE USING (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id() AND status = 'PAID');
`;

// ============================================================================
// CLIENT ACCOUNT (TRUST MONEY) LEDGER
// Money held for clients, per matter and per designated client bank account.
// Entries are append-only; a payout waits for a second person's approval; the
// database refuses any posting that would take a matter's balance in an
// account below zero.
// ============================================================================
export const LEGALOS_CLIENT_MONEY_SQL = `
CREATE TABLE IF NOT EXISTS client_bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 3 AND 120),
  bank_name text NOT NULL CHECK (char_length(bank_name) BETWEEN 2 AND 120),
  account_number_last4 text NOT NULL CHECK (account_number_last4 ~ '^[0-9]{4}$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active boolean NOT NULL DEFAULT true,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, bank_name, account_number_last4)
);

CREATE TABLE IF NOT EXISTS client_money_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  bank_account_id uuid NOT NULL REFERENCES client_bank_accounts(id),
  entry_type text NOT NULL CHECK (entry_type IN ('RECEIPT','PAYMENT','TRANSFER_TO_OFFICE','REFUND','REVERSAL')),
  direction text NOT NULL CHECK (direction IN ('IN','OUT')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL,
  entry_date date NOT NULL,
  counterparty text NOT NULL CHECK (char_length(counterparty) BETWEEN 2 AND 200),
  bank_reference text,
  purpose text NOT NULL CHECK (char_length(purpose) BETWEEN 3 AND 500),
  fee_entry_id uuid REFERENCES fee_entries(id),
  evidence_document_version_id uuid REFERENCES document_versions(id),
  status text NOT NULL CHECK (status IN ('PENDING_APPROVAL','POSTED','REJECTED')),
  reversal_of_id uuid UNIQUE REFERENCES client_money_entries(id),
  requested_by_user_id uuid NOT NULL REFERENCES users(id),
  decided_by_user_id uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_note text,
  share_with_client boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((entry_type = 'REVERSAL') = (reversal_of_id IS NOT NULL)),
  CHECK (entry_type = 'REVERSAL' OR (entry_type = 'RECEIPT') = (direction = 'IN')),
  CHECK (fee_entry_id IS NULL OR entry_type = 'TRANSFER_TO_OFFICE'),
  -- Money in and reversals post at once; everything else waits for approval.
  CHECK (entry_type IN ('RECEIPT','REVERSAL') OR status <> 'POSTED' OR decided_by_user_id IS NOT NULL),
  -- Four eyes: whoever asked for a payout cannot approve it.
  CHECK (status <> 'POSTED' OR decided_by_user_id IS NULL OR decided_by_user_id <> requested_by_user_id)
);
ALTER TABLE client_money_entries ADD COLUMN IF NOT EXISTS fee_note_id uuid REFERENCES fee_notes(id);
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'client_money_entries_fee_note_type') THEN
    ALTER TABLE client_money_entries ADD CONSTRAINT client_money_entries_fee_note_type
      CHECK (fee_note_id IS NULL OR (entry_type = 'TRANSFER_TO_OFFICE' AND fee_entry_id IS NULL));
  END IF;
END
$do$;
CREATE INDEX IF NOT EXISTS client_money_entries_matter_idx ON client_money_entries (matter_id, bank_account_id, status);
CREATE INDEX IF NOT EXISTS client_money_entries_account_idx ON client_money_entries (bank_account_id, entry_date);
CREATE INDEX IF NOT EXISTS client_money_entries_pending_idx ON client_money_entries (tenant_id) WHERE status = 'PENDING_APPROVAL';

CREATE TABLE IF NOT EXISTS client_money_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bank_account_id uuid NOT NULL REFERENCES client_bank_accounts(id),
  period_end date NOT NULL,
  statement_balance_minor bigint NOT NULL,
  ledger_balance_minor bigint NOT NULL,
  difference_minor bigint NOT NULL,
  explanation text,
  matter_balances jsonb NOT NULL DEFAULT '[]'::jsonb,
  reconciled_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (difference_minor = statement_balance_minor - ledger_balance_minor),
  CHECK (difference_minor = 0 OR char_length(coalesce(explanation, '')) >= 10)
);
CREATE INDEX IF NOT EXISTS client_money_recs_account_idx ON client_money_reconciliations (bank_account_id, period_end DESC);

-- Entries are history. The only change ever allowed is a pending payout being
-- approved or rejected (and its bank reference filled in when it is paid).
CREATE OR REPLACE FUNCTION client_money_entry_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  bal bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'PENDING_APPROVAL' OR NEW.status NOT IN ('POSTED','REJECTED') THEN
      RAISE EXCEPTION 'CLIENT_MONEY_IMMUTABLE: a % entry cannot change', OLD.status USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.tenant_id, NEW.matter_id, NEW.bank_account_id, NEW.entry_type, NEW.direction, NEW.amount_minor,
        NEW.currency, NEW.entry_date, NEW.counterparty, NEW.purpose, NEW.fee_entry_id, NEW.fee_note_id,
        NEW.evidence_document_version_id, NEW.reversal_of_id, NEW.requested_by_user_id, NEW.created_at,
        NEW.share_with_client)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.matter_id, OLD.bank_account_id, OLD.entry_type, OLD.direction, OLD.amount_minor,
        OLD.currency, OLD.entry_date, OLD.counterparty, OLD.purpose, OLD.fee_entry_id, OLD.fee_note_id,
        OLD.evidence_document_version_id, OLD.reversal_of_id, OLD.requested_by_user_id, OLD.created_at,
        OLD.share_with_client) THEN
      RAISE EXCEPTION 'CLIENT_MONEY_IMMUTABLE: only the decision can be recorded' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.decided_by_user_id IS NULL OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'CLIENT_MONEY_DECISION_INCOMPLETE' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF NEW.status = 'POSTED' AND NEW.direction = 'OUT' THEN
    -- Serialise postings per matter and account so two payouts cannot both pass.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.matter_id::text || ':' || NEW.bank_account_id::text, 7177));
    SELECT coalesce(sum(CASE WHEN direction = 'IN' THEN amount_minor ELSE -amount_minor END), 0)
      INTO bal
      FROM client_money_entries
     WHERE matter_id = NEW.matter_id AND bank_account_id = NEW.bank_account_id
       AND status = 'POSTED' AND id <> NEW.id;
    IF bal - NEW.amount_minor < 0 THEN
      RAISE EXCEPTION 'CLIENT_MONEY_OVERDRAWN: balance % is less than %', bal, NEW.amount_minor USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS client_money_entry_guard_trg ON client_money_entries;
CREATE TRIGGER client_money_entry_guard_trg
  BEFORE INSERT OR UPDATE ON client_money_entries
  FOR EACH ROW EXECUTE FUNCTION client_money_entry_guard();

ALTER TABLE client_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_bank_accounts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS client_bank_accounts_tenant ON client_bank_accounts;
CREATE POLICY client_bank_accounts_tenant ON client_bank_accounts
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

ALTER TABLE client_money_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_money_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS client_money_entries_workspace ON client_money_entries;
CREATE POLICY client_money_entries_workspace ON client_money_entries
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
-- The client sees every posted movement on their own matter (their statement
-- must add up); share_with_client only controls the timeline announcement.
DROP POLICY IF EXISTS client_money_entries_portal ON client_money_entries;
CREATE POLICY client_money_entries_portal ON client_money_entries
  FOR SELECT USING (
    status = 'POSTED'
    AND can_portal_view_item(matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT'])
  );

ALTER TABLE client_money_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_money_reconciliations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS client_money_recs_tenant ON client_money_reconciliations;
CREATE POLICY client_money_recs_tenant ON client_money_reconciliations
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());
`;

export const LEGALOS_PROPERTY_SQL = `
-- Property completion tracker: one settings row per matter, one row per step
CREATE TABLE IF NOT EXISTS property_completions (
  matter_id uuid PRIMARY KEY REFERENCES matters(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  share_with_client boolean NOT NULL DEFAULT true,
  target_completion_date date,
  visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT','BUYER']::text[],
  updated_by_user_id uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS property_completion_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  step_code text NOT NULL CHECK (step_code IN (
    'OFFER_ACCEPTED','SEARCHES_DONE','CONTRACT_SIGNED','PRICE_PAID','DEED_EXECUTED',
    'DEED_STAMPED','CONSENT_APPLIED','CONSENT_GRANTED','REGISTERED','POSSESSION')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','NOT_NEEDED')),
  done_on date,
  reference text,
  note text,
  evidence_document_version_id uuid REFERENCES document_versions(id),
  deadline_obligation_id uuid REFERENCES obligations(id),
  updated_by_user_id uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (matter_id, step_code),
  CHECK (status <> 'DONE' OR done_on IS NOT NULL)
);
ALTER TABLE property_completions
  ADD COLUMN IF NOT EXISTS visible_to_party_roles text[] NOT NULL DEFAULT ARRAY['CLIENT','BUYER']::text[];
CREATE INDEX IF NOT EXISTS property_completion_steps_tenant_idx ON property_completion_steps (tenant_id, matter_id);

ALTER TABLE property_completions ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_completions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS property_completions_workspace ON property_completions;
CREATE POLICY property_completions_workspace ON property_completions
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS property_completions_portal ON property_completions;
CREATE POLICY property_completions_portal ON property_completions
  FOR SELECT USING (
    property_completions.share_with_client
    AND can_portal_view_item(property_completions.matter_id, 'SELECTED_PARTY_ROLES', property_completions.visible_to_party_roles)
  );

ALTER TABLE property_completion_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE property_completion_steps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS property_completion_steps_workspace ON property_completion_steps;
CREATE POLICY property_completion_steps_workspace ON property_completion_steps
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS property_completion_steps_portal ON property_completion_steps;
CREATE POLICY property_completion_steps_portal ON property_completion_steps
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM property_completions pc
             WHERE pc.matter_id = property_completion_steps.matter_id AND pc.share_with_client
               AND can_portal_view_item(pc.matter_id, 'SELECTED_PARTY_ROLES', pc.visible_to_party_roles))
  );
`;

export const LEGALOS_CAC_SQL = `
-- CAC secretarial: entities a firm looks after for a client matter
CREATE TABLE IF NOT EXISTS cac_entities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('PRIVATE_COMPANY','PUBLIC_COMPANY','GUARANTEE_COMPANY','BUSINESS_NAME','INCORPORATED_TRUSTEES')),
  name text NOT NULL,
  registration_number text NOT NULL,
  registered_on date NOT NULL,
  registered_address text NOT NULL,
  agm_exempt boolean NOT NULL DEFAULT false,
  last_agm_on date,
  share_with_client boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','STRUCK_OFF','WOUND_UP')),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, entity_type, registration_number)
);
CREATE INDEX IF NOT EXISTS cac_entities_matter_idx ON cac_entities (matter_id);

CREATE TABLE IF NOT EXISTS cac_people (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  entity_id uuid NOT NULL REFERENCES cac_entities(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('DIRECTOR','SECRETARY','SHAREHOLDER','PSC','PROPRIETOR','PARTNER','TRUSTEE')),
  full_name text NOT NULL,
  nationality text,
  address text,
  appointed_on date NOT NULL,
  ceased_on date,
  cease_reason text,
  shares_held bigint CHECK (shares_held IS NULL OR shares_held > 0),
  share_class text,
  control_nature text,
  control_percent numeric(5,2),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ceased_on IS NULL OR ceased_on >= appointed_on)
);
CREATE INDEX IF NOT EXISTS cac_people_entity_idx ON cac_people (entity_id, role);

-- People leave the register by being ceased; the history is kept.
CREATE OR REPLACE FUNCTION cac_people_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.ceased_on IS NOT NULL THEN
    RAISE EXCEPTION 'CAC_REGISTER_HISTORY: a ceased entry cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.entity_id, NEW.role, NEW.full_name, NEW.appointed_on, NEW.created_at)
     IS DISTINCT FROM (OLD.entity_id, OLD.role, OLD.full_name, OLD.appointed_on, OLD.created_at) THEN
    RAISE EXCEPTION 'CAC_REGISTER_HISTORY: only the cessation can be recorded' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS cac_people_guard_trg ON cac_people;
CREATE TRIGGER cac_people_guard_trg BEFORE UPDATE ON cac_people FOR EACH ROW EXECUTE FUNCTION cac_people_guard();

CREATE TABLE IF NOT EXISTS cac_filings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  entity_id uuid NOT NULL REFERENCES cac_entities(id) ON DELETE CASCADE,
  filing_type text NOT NULL CHECK (filing_type IN ('ANNUAL_RETURN','AGM','CHANGE_OF_DIRECTORS','CHANGE_OF_SECRETARY',
    'ALLOTMENT_OF_SHARES','TRANSFER_OF_SHARES','PSC_NOTICE','REGISTERED_ADDRESS','CHANGE_OF_PARTNERS','CHANGE_OF_TRUSTEES','OTHER')),
  title text NOT NULL,
  period_year integer,
  basis text,
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'DUE' CHECK (status IN ('DUE','FILED','NOT_NEEDED')),
  filed_on date,
  cac_reference text,
  note text,
  evidence_document_version_id uuid REFERENCES document_versions(id),
  triggered_by_person_id uuid REFERENCES cac_people(id),
  obligation_id uuid REFERENCES obligations(id),
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'FILED' OR filed_on IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cac_filings_entity_idx ON cac_filings (entity_id, due_date);
CREATE INDEX IF NOT EXISTS cac_filings_tenant_due_idx ON cac_filings (tenant_id, status, due_date);
-- One annual return and one AGM per entity per year.
CREATE UNIQUE INDEX IF NOT EXISTS cac_filings_yearly_uniq ON cac_filings (entity_id, filing_type, period_year)
  WHERE filing_type IN ('ANNUAL_RETURN','AGM');

ALTER TABLE cac_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE cac_entities FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cac_entities_workspace ON cac_entities;
CREATE POLICY cac_entities_workspace ON cac_entities
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS cac_entities_portal ON cac_entities;
CREATE POLICY cac_entities_portal ON cac_entities
  FOR SELECT USING (
    cac_entities.share_with_client
    AND can_portal_view_item(cac_entities.matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT']::text[])
  );

ALTER TABLE cac_people ENABLE ROW LEVEL SECURITY;
ALTER TABLE cac_people FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cac_people_workspace ON cac_people;
CREATE POLICY cac_people_workspace ON cac_people
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

ALTER TABLE cac_filings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cac_filings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cac_filings_workspace ON cac_filings;
CREATE POLICY cac_filings_workspace ON cac_filings
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS cac_filings_portal ON cac_filings;
CREATE POLICY cac_filings_portal ON cac_filings
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM cac_entities e
             WHERE e.id = cac_filings.entity_id AND e.share_with_client
               AND can_portal_view_item(e.matter_id, 'SELECTED_PARTY_ROLES', ARRAY['CLIENT']::text[]))
  );
`;

/**
 * Client updates: a feed of short messages to the people on a matter, kept in
 * their portal and sent by WhatsApp to those who have agreed to it.
 */
export const LEGALOS_CLIENT_UPDATES_SQL = `
ALTER TABLE matters ADD COLUMN IF NOT EXISTS whatsapp_auto_updates boolean NOT NULL DEFAULT false;

-- One row per person on a matter: their number and whether they agreed.
CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  party_id uuid NOT NULL UNIQUE REFERENCES matter_parties(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  phone_e164 text CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\\+[1-9][0-9]{7,14}$'),
  opted_in boolean NOT NULL DEFAULT false,
  consent_source text CHECK (consent_source IN ('STAFF_RECORDED', 'PORTAL')),
  consent_note text,
  consent_at timestamptz,
  client_opted_out_at timestamptz,
  updated_by_user_id uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT opted_in OR (phone_e164 IS NOT NULL AND consent_source IS NOT NULL AND consent_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS whatsapp_contacts_matter_idx ON whatsapp_contacts (matter_id);

-- A client who switched WhatsApp off in the portal is the only one who can switch it back on.
CREATE OR REPLACE FUNCTION whatsapp_contacts_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id, NEW.matter_id, NEW.party_id, NEW.user_id)
       IS DISTINCT FROM (OLD.tenant_id, OLD.matter_id, OLD.party_id, OLD.user_id) THEN
    RAISE EXCEPTION 'WHATSAPP_CONTACT_FIXED: the person cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF app_mode() = 'PORTAL' THEN
    IF NEW.user_id <> app_user_id() THEN
      RAISE EXCEPTION 'WHATSAPP_CONTACT_FIXED: not your contact' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.client_opted_out_at IS NOT NULL AND NEW.opted_in THEN
    RAISE EXCEPTION 'WHATSAPP_CLIENT_OPTED_OUT: the client turned WhatsApp off in their portal' USING ERRCODE = 'check_violation';
  ELSIF TG_OP = 'UPDATE' AND NEW.client_opted_out_at IS DISTINCT FROM OLD.client_opted_out_at THEN
    RAISE EXCEPTION 'WHATSAPP_CONTACT_FIXED: only the client records their own opt-out' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS whatsapp_contacts_guard_trg ON whatsapp_contacts;
CREATE TRIGGER whatsapp_contacts_guard_trg BEFORE INSERT OR UPDATE ON whatsapp_contacts
  FOR EACH ROW EXECUTE FUNCTION whatsapp_contacts_guard();

CREATE TABLE IF NOT EXISTS client_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('MANUAL','COURT_DATE_SET','COURT_DATE_VACATED','COURT_OUTCOME',
                                     'FEE_NOTE_ISSUED','FEE_NOTE_PAYMENT_RECEIVED','COMPLETION_STEP','CAC_FILED')),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  audience_roles text[] NOT NULL CHECK (cardinality(audience_roles) > 0),
  created_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_updates_matter_idx ON client_updates (matter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS client_update_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  update_id uuid NOT NULL REFERENCES client_updates(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES whatsapp_contacts(id) ON DELETE CASCADE,
  phone_e164 text NOT NULL,
  message_text text NOT NULL,
  template_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','FAILED','NOT_CONFIGURED','CANCELLED')),
  attempts integer NOT NULL DEFAULT 0,
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  provider_message_id text,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (update_id, contact_id)
);
CREATE INDEX IF NOT EXISTS client_update_deliveries_due_idx ON client_update_deliveries (status, scheduled_for);

ALTER TABLE whatsapp_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_contacts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS whatsapp_contacts_workspace ON whatsapp_contacts;
CREATE POLICY whatsapp_contacts_workspace ON whatsapp_contacts
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS whatsapp_contacts_portal ON whatsapp_contacts;
CREATE POLICY whatsapp_contacts_portal ON whatsapp_contacts
  FOR ALL USING (app_mode() = 'PORTAL' AND user_id = app_user_id() AND can_portal_access_matter(matter_id))
  WITH CHECK (
    app_mode() = 'PORTAL' AND user_id = app_user_id() AND can_portal_access_matter(matter_id)
    AND EXISTS (SELECT 1 FROM matter_parties mp
                 WHERE mp.id = whatsapp_contacts.party_id AND mp.matter_id = whatsapp_contacts.matter_id
                   AND mp.user_id = app_user_id() AND mp.tenant_id = whatsapp_contacts.tenant_id)
  );

ALTER TABLE client_updates ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_updates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS client_updates_workspace ON client_updates;
CREATE POLICY client_updates_workspace ON client_updates
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS client_updates_portal ON client_updates;
CREATE POLICY client_updates_portal ON client_updates
  FOR SELECT USING (can_portal_view_item(client_updates.matter_id, 'SELECTED_PARTY_ROLES', client_updates.audience_roles));

ALTER TABLE client_update_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_update_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS client_update_deliveries_workspace ON client_update_deliveries;
CREATE POLICY client_update_deliveries_workspace ON client_update_deliveries
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

-- Sender: claims due WhatsApp messages; drops any whose person has since opted out,
-- changed number, or lost their place on the matter.
CREATE OR REPLACE FUNCTION legalos_claim_client_update_deliveries(p_now timestamptz, p_limit integer, p_lease_seconds integer)
RETURNS SETOF client_update_deliveries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Background workers only: never from inside a signed-in request.
  IF app_mode() <> 'NONE' THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE client_update_deliveries d
     SET status = 'CANCELLED', last_error = 'NO_LONGER_OPTED_IN'
   WHERE d.status = 'PENDING'
     AND d.scheduled_for <= p_now
     AND NOT EXISTS (
       SELECT 1 FROM whatsapp_contacts c
        JOIN matter_parties mp ON mp.id = c.party_id
        JOIN client_updates u ON u.id = d.update_id
        WHERE c.id = d.contact_id AND c.opted_in AND c.phone_e164 = d.phone_e164
          AND mp.party_role = ANY(u.audience_roles)
     );

  RETURN QUERY
  UPDATE client_update_deliveries d
     SET status = 'SENDING',
         attempts = d.attempts + 1,
         locked_until = p_now + make_interval(secs => p_lease_seconds)
   WHERE d.id IN (
     SELECT c.id FROM client_update_deliveries c
      WHERE (c.status = 'PENDING' AND c.scheduled_for <= p_now)
         OR (c.status = 'SENDING' AND c.locked_until < p_now)
      ORDER BY c.scheduled_for
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
   )
  RETURNING d.*;
END;
$$;

CREATE OR REPLACE FUNCTION legalos_complete_client_update_delivery(
  p_id uuid, p_outcome text, p_provider_message_id text, p_error text, p_max_attempts integer, p_retry_at timestamptz
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text;
BEGIN
  -- Background workers only: never from inside a signed-in request.
  IF app_mode() <> 'NONE' THEN
    RAISE EXCEPTION 'WORKER_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE client_update_deliveries d
     SET status = CASE
                    WHEN p_outcome = 'SENT' THEN 'SENT'
                    WHEN p_outcome = 'NOT_CONFIGURED' THEN 'NOT_CONFIGURED'
                    WHEN d.attempts >= p_max_attempts THEN 'FAILED'
                    ELSE 'PENDING'
                  END,
         sent_at = CASE WHEN p_outcome = 'SENT' THEN now() ELSE d.sent_at END,
         provider_message_id = COALESCE(p_provider_message_id, d.provider_message_id),
         last_error = CASE WHEN p_outcome = 'SENT' THEN NULL ELSE left(p_error, 500) END,
         scheduled_for = CASE WHEN p_outcome = 'FAILED' THEN p_retry_at ELSE d.scheduled_for END,
         locked_until = NULL
   WHERE d.id = p_id AND d.status = 'SENDING'
  RETURNING d.status INTO v_status;
  RETURN v_status;
END;
$$;
`;

/**
 * Compliance: conflict checks, client due diligence, cash receipts.
 */
export const LEGALOS_COMPLIANCE_SQL = `
CREATE TABLE IF NOT EXISTS compliance_settings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  require_conflict_check boolean NOT NULL DEFAULT false,
  cash_limit_individual_minor bigint NOT NULL DEFAULT 500000000 CHECK (cash_limit_individual_minor > 0),
  cash_limit_company_minor bigint NOT NULL DEFAULT 1000000000 CHECK (cash_limit_company_minor > 0),
  cdd_review_months_high integer NOT NULL DEFAULT 12 CHECK (cdd_review_months_high BETWEEN 1 AND 60),
  cdd_review_months_standard integer NOT NULL DEFAULT 36 CHECK (cdd_review_months_standard BETWEEN 1 AND 120),
  updated_by_user_id uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS conflict_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid REFERENCES matters(id) ON DELETE SET NULL,
  description text NOT NULL CHECK (char_length(description) BETWEEN 3 AND 300),
  names jsonb NOT NULL,
  hit_count integer NOT NULL DEFAULT 0,
  adverse_count integer NOT NULL DEFAULT 0,
  -- Hits in restricted matters as opaque hit ids with side/source/strength only: no matter, no name on file.
  restricted_summary jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CLEAR','WAIVED','DECLINED')),
  decision_note text,
  decided_by_user_id uuid REFERENCES users(id),
  decided_at timestamptz,
  used_for_matter_id uuid UNIQUE REFERENCES matters(id) ON DELETE SET NULL,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conflict_checks_tenant_idx ON conflict_checks (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS conflict_checks_matter_idx ON conflict_checks (matter_id);

CREATE TABLE IF NOT EXISTS conflict_check_hits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  check_id uuid NOT NULL REFERENCES conflict_checks(id) ON DELETE CASCADE,
  searched_name text NOT NULL,
  side text NOT NULL,
  source text NOT NULL,
  strength text NOT NULL CHECK (strength IN ('EXACT','STRONG','POSSIBLE')),
  adverse boolean NOT NULL,
  matched_name text NOT NULL,
  matter_id uuid REFERENCES matters(id) ON DELETE SET NULL,
  matter_reference text,
  matter_title text,
  matter_restricted boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS conflict_check_hits_check_idx ON conflict_check_hits (check_id);

-- A decided check is a record: it can only be linked once to the matter it cleared.
CREATE OR REPLACE FUNCTION conflict_checks_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF (NEW.tenant_id, NEW.description, NEW.names, NEW.hit_count, NEW.adverse_count, NEW.restricted_summary, NEW.created_by_user_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.description, OLD.names, OLD.hit_count, OLD.adverse_count, OLD.restricted_summary, OLD.created_by_user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_FIXED: what was searched and found cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'PENDING' AND (NEW.status, NEW.decision_note, NEW.decided_by_user_id, NEW.decided_at)
     IS DISTINCT FROM (OLD.status, OLD.decision_note, OLD.decided_by_user_id, OLD.decided_at) THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_DECIDED: the decision is final; run a new check' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.used_for_matter_id IS NOT NULL AND NEW.used_for_matter_id IS DISTINCT FROM OLD.used_for_matter_id THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_USED: already used to open a matter' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.used_for_matter_id IS NOT NULL AND NEW.status NOT IN ('CLEAR','WAIVED') THEN
    RAISE EXCEPTION 'CONFLICT_CHECK_NOT_CLEARED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS conflict_checks_guard_trg ON conflict_checks;
CREATE TRIGGER conflict_checks_guard_trg BEFORE UPDATE ON conflict_checks FOR EACH ROW EXECUTE FUNCTION conflict_checks_guard();

-- Every name the firm holds, across every matter, for the conflict search.
-- A conflict search must see restricted matters too; the API stores those hits
-- and shows their details only to people who can open the matter.
CREATE OR REPLACE FUNCTION legalos_conflict_candidates()
RETURNS TABLE (source text, matter_id uuid, matter_reference text, matter_title text, matter_restricted boolean, name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant uuid := app_tenant_id();
BEGIN
  IF app_mode() <> 'WORKSPACE' OR v_tenant IS NULL OR app_user_id() IS NULL THEN
    RAISE EXCEPTION 'CONFLICT_SEARCH_WORKSPACE_ONLY' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN QUERY
  WITH m AS (SELECT id, reference_code, title, is_restricted FROM matters WHERE tenant_id = v_tenant),
  names AS (
    SELECT CASE mp.party_role WHEN 'CLIENT' THEN 'PARTY_CLIENT' WHEN 'COUNTERPARTY' THEN 'PARTY_COUNTERPARTY' ELSE 'PARTY_OTHER' END AS src,
           mp.matter_id AS mid, u.full_name AS nm
      FROM matter_parties mp JOIN users u ON u.id = mp.user_id WHERE mp.tenant_id = v_tenant
    UNION ALL
    SELECT CASE mp.party_role WHEN 'CLIENT' THEN 'PARTY_CLIENT' WHEN 'COUNTERPARTY' THEN 'PARTY_COUNTERPARTY' ELSE 'PARTY_OTHER' END,
           mp.matter_id, mp.organization_name
      FROM matter_parties mp WHERE mp.tenant_id = v_tenant AND mp.organization_name IS NOT NULL
    UNION ALL
    SELECT 'COURT_OTHER_SIDE', c.matter_id, c.other_side FROM court_cases c WHERE c.tenant_id = v_tenant AND c.other_side IS NOT NULL
    UNION ALL
    SELECT 'CONTRACT_COUNTERPARTY', k.matter_id, k.counterparty_name FROM contracts k WHERE k.tenant_id = v_tenant
    UNION ALL
    SELECT 'CAC_ENTITY', e.matter_id, e.name FROM cac_entities e WHERE e.tenant_id = v_tenant
    UNION ALL
    SELECT 'CAC_PERSON', p.matter_id, p.full_name FROM cac_people p WHERE p.tenant_id = v_tenant
    UNION ALL
    SELECT 'FEE_NOTE_BILLED', f.matter_id, f.bill_to_name FROM fee_notes f WHERE f.tenant_id = v_tenant
    UNION ALL
    SELECT 'CLIENT_MONEY', x.matter_id, x.counterparty FROM client_money_entries x WHERE x.tenant_id = v_tenant AND x.status = 'POSTED'
  )
  SELECT DISTINCT n.src, n.mid, m.reference_code, m.title, m.is_restricted, n.nm
    FROM names n JOIN m ON m.id = n.mid
   WHERE n.nm IS NOT NULL AND char_length(n.nm) > 1
  UNION ALL
  -- A declined check run on a restricted matter stays masked like that matter.
  SELECT DISTINCT 'DECLINED_ENQUIRY', cc.matter_id, dm.reference_code, cc.description, coalesce(dm.is_restricted, false), nm.value->>'name'
    FROM conflict_checks cc CROSS JOIN LATERAL jsonb_array_elements(cc.names) nm
    LEFT JOIN matters dm ON dm.id = cc.matter_id
   WHERE cc.tenant_id = v_tenant AND cc.status = 'DECLINED';
END;
$$;

CREATE TABLE IF NOT EXISTS cdd_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  client_user_id uuid NOT NULL REFERENCES users(id),
  matter_id uuid NOT NULL REFERENCES matters(id),
  client_type text NOT NULL CHECK (client_type IN ('INDIVIDUAL','COMPANY')),
  id_type text NOT NULL,
  id_last4 text NOT NULL CHECK (id_last4 ~ '^[A-Za-z0-9]{2,4}$'),
  id_document_version_id uuid REFERENCES document_versions(id),
  verified_on date NOT NULL,
  risk text NOT NULL CHECK (risk IN ('LOW','MEDIUM','HIGH')),
  pep boolean NOT NULL DEFAULT false,
  pep_note text,
  source_of_funds text,
  beneficial_owners jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  review_due date NOT NULL,
  needs_approval boolean NOT NULL,
  approved_by_user_id uuid REFERENCES users(id),
  approved_at timestamptz,
  recorded_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT pep OR risk = 'HIGH'),
  CHECK (approved_by_user_id IS NULL OR approved_by_user_id <> recorded_by_user_id)
);
CREATE INDEX IF NOT EXISTS cdd_records_client_idx ON cdd_records (tenant_id, client_user_id, created_at DESC);

-- A due diligence record is kept as recorded; a high-risk one is approved once, by someone else.
CREATE OR REPLACE FUNCTION cdd_records_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.approved_by_user_id IS NOT NULL
     OR NOT OLD.needs_approval
     OR (to_jsonb(NEW) - 'approved_by_user_id' - 'approved_at') IS DISTINCT FROM (to_jsonb(OLD) - 'approved_by_user_id' - 'approved_at')
     OR NEW.approved_by_user_id IS NULL THEN
    RAISE EXCEPTION 'CDD_RECORD_FIXED: record a new review instead' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS cdd_records_guard_trg ON cdd_records;
CREATE TRIGGER cdd_records_guard_trg BEFORE UPDATE ON cdd_records FOR EACH ROW EXECUTE FUNCTION cdd_records_guard();

ALTER TABLE client_money_entries ADD COLUMN IF NOT EXISTS received_as text NOT NULL DEFAULT 'TRANSFER';
ALTER TABLE client_money_entries ADD COLUMN IF NOT EXISTS cash_note text;
DO $$ BEGIN
  ALTER TABLE client_money_entries ADD CONSTRAINT client_money_entries_received_as_chk
    CHECK (received_as IN ('TRANSFER','CASH','CHEQUE','OTHER'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE compliance_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS compliance_settings_workspace ON compliance_settings;
CREATE POLICY compliance_settings_workspace ON compliance_settings
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

ALTER TABLE conflict_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE conflict_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS conflict_checks_workspace ON conflict_checks;
CREATE POLICY conflict_checks_workspace ON conflict_checks
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id()
                 AND (matter_id IS NULL OR can_workspace_access_matter(tenant_id, matter_id)))
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id()
              AND (matter_id IS NULL OR can_workspace_access_matter(tenant_id, matter_id)));

ALTER TABLE conflict_check_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE conflict_check_hits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS conflict_check_hits_read ON conflict_check_hits;
CREATE POLICY conflict_check_hits_read ON conflict_check_hits
  FOR SELECT USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id()
                    AND (matter_id IS NULL OR can_workspace_access_matter(tenant_id, matter_id)));
DROP POLICY IF EXISTS conflict_check_hits_insert ON conflict_check_hits;
CREATE POLICY conflict_check_hits_insert ON conflict_check_hits
  FOR INSERT WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id());

ALTER TABLE cdd_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE cdd_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS cdd_records_workspace ON cdd_records;
CREATE POLICY cdd_records_workspace ON cdd_records
  FOR ALL USING (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id() AND can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (app_mode() = 'WORKSPACE' AND tenant_id = app_tenant_id() AND can_workspace_access_matter(tenant_id, matter_id));
`;

export const LEGALOS_EVIDENCE_SQL = `
-- s.84 Evidence Act certificates for computer-generated documents
CREATE TABLE IF NOT EXISTS evidence_certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  court_case_id uuid REFERENCES court_cases(id),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','FINAL','WITHDRAWN')),
  inputs jsonb NOT NULL,
  document_version_ids uuid[] NOT NULL CHECK (cardinality(document_version_ids) BETWEEN 1 AND 50),
  dated date,
  final_text text,
  final_sha256 char(64),
  finalized_by_user_id uuid REFERENCES users(id),
  finalized_at timestamptz,
  signed_copy_version_id uuid REFERENCES document_versions(id),
  signed_copy_added_at timestamptz,
  withdrawn_reason text,
  withdrawn_by_user_id uuid REFERENCES users(id),
  withdrawn_at timestamptz,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (finalized_at IS NULL OR (final_text IS NOT NULL AND final_sha256 IS NOT NULL AND dated IS NOT NULL)),
  CHECK (status <> 'FINAL' OR finalized_at IS NOT NULL),
  CHECK ((status = 'WITHDRAWN') = (withdrawn_at IS NOT NULL)),
  CHECK (status <> 'WITHDRAWN' OR char_length(coalesce(withdrawn_reason, '')) >= 5),
  CHECK (signed_copy_version_id IS NULL OR finalized_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS evidence_certificates_matter_idx ON evidence_certificates (matter_id, created_at DESC);

-- A final certificate is locked. Afterwards the only changes are attaching the
-- signed copy once, and withdrawing it with a reason.
CREATE OR REPLACE FUNCTION evidence_certificates_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.status = 'WITHDRAWN' THEN
    RAISE EXCEPTION 'CERTIFICATE_FINAL: a withdrawn certificate cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.matter_id, NEW.created_by_user_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.matter_id, OLD.created_by_user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'CERTIFICATE_FINAL: ownership cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'FINAL' THEN
    IF (NEW.inputs, NEW.document_version_ids, NEW.court_case_id, NEW.dated, NEW.final_text, NEW.final_sha256,
        NEW.finalized_by_user_id, NEW.finalized_at)
       IS DISTINCT FROM
       (OLD.inputs, OLD.document_version_ids, OLD.court_case_id, OLD.dated, OLD.final_text, OLD.final_sha256,
        OLD.finalized_by_user_id, OLD.finalized_at)
       OR (OLD.signed_copy_version_id IS NOT NULL AND NEW.signed_copy_version_id IS DISTINCT FROM OLD.signed_copy_version_id)
       OR NEW.status NOT IN ('FINAL','WITHDRAWN') THEN
      RAISE EXCEPTION 'CERTIFICATE_FINAL: a final certificate is locked; withdraw it and prepare a new one'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS evidence_certificates_guard_update_trg ON evidence_certificates;
CREATE TRIGGER evidence_certificates_guard_update_trg BEFORE UPDATE ON evidence_certificates
  FOR EACH ROW EXECUTE FUNCTION evidence_certificates_guard_update();

-- Court bundles: an ordered, paginated set of exhibits built from the Matter Vault
CREATE TABLE IF NOT EXISTS court_bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  court_case_id uuid REFERENCES court_cases(id),
  title text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 200),
  court_name text,
  suit_number text,
  parties text,
  filed_by text,
  exhibit_prefix text NOT NULL DEFAULT '' CHECK (exhibit_prefix ~ '^[A-Z]{0,4}$'),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','FINAL')),
  output_version_id uuid REFERENCES document_versions(id),
  output_sha256 char(64),
  total_pages integer,
  manifest jsonb,
  manifest_sha256 char(64),
  finalized_by_user_id uuid REFERENCES users(id),
  finalized_at timestamptz,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'FINAL') = (finalized_at IS NOT NULL)),
  CHECK (status <> 'FINAL' OR (output_version_id IS NOT NULL AND manifest_sha256 IS NOT NULL AND total_pages > 0))
);
CREATE INDEX IF NOT EXISTS court_bundles_matter_idx ON court_bundles (matter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS court_bundle_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  bundle_id uuid NOT NULL REFERENCES court_bundles(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 1),
  document_version_id uuid NOT NULL REFERENCES document_versions(id),
  description text NOT NULL CHECK (char_length(description) BETWEEN 2 AND 300),
  document_date date,
  certificate_id uuid REFERENCES evidence_certificates(id),
  page_from integer,
  page_to integer,
  UNIQUE (bundle_id, document_version_id),
  CONSTRAINT court_bundle_items_position_key UNIQUE (bundle_id, position) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS court_bundle_items_bundle_idx ON court_bundle_items (bundle_id, position);

CREATE OR REPLACE FUNCTION court_bundles_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.status = 'FINAL' THEN
    RAISE EXCEPTION 'BUNDLE_FINAL: a final bundle cannot change; start a new one' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.matter_id) IS DISTINCT FROM (OLD.tenant_id, OLD.matter_id) THEN
    RAISE EXCEPTION 'BUNDLE_FINAL: a bundle cannot move' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS court_bundles_guard_update_trg ON court_bundles;
CREATE TRIGGER court_bundles_guard_update_trg BEFORE UPDATE ON court_bundles
  FOR EACH ROW EXECUTE FUNCTION court_bundles_guard_update();

-- Items change only while their bundle is a draft.
CREATE OR REPLACE FUNCTION court_bundle_items_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM court_bundles WHERE id = COALESCE(NEW.bundle_id, OLD.bundle_id);
  IF v_status = 'FINAL' THEN
    RAISE EXCEPTION 'BUNDLE_FINAL: a final bundle cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.bundle_id, NEW.tenant_id, NEW.matter_id) IS DISTINCT FROM (OLD.bundle_id, OLD.tenant_id, OLD.matter_id) THEN
    RAISE EXCEPTION 'BUNDLE_FINAL: an item cannot move bundle' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS court_bundle_items_guard_trg ON court_bundle_items;
CREATE TRIGGER court_bundle_items_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON court_bundle_items
  FOR EACH ROW EXECUTE FUNCTION court_bundle_items_guard();

ALTER TABLE evidence_certificates ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_certificates FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS evidence_certificates_workspace ON evidence_certificates;
CREATE POLICY evidence_certificates_workspace ON evidence_certificates
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

ALTER TABLE court_bundles ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_bundles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_bundles_workspace ON court_bundles;
CREATE POLICY court_bundles_workspace ON court_bundles
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));

ALTER TABLE court_bundle_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE court_bundle_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS court_bundle_items_workspace ON court_bundle_items;
CREATE POLICY court_bundle_items_workspace ON court_bundle_items
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
`;

export const LEGALOS_SIGNATURES_SQL = `
-- Electronic signatures on PDFs in the Matter Vault. Each request pins one
-- exact document version (by id and SHA-256). Signers are LegalOS users:
-- firm staff, or clients through their portal.
CREATE TABLE IF NOT EXISTS signature_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id),
  source_version_id uuid NOT NULL REFERENCES document_versions(id),
  source_sha256 char(64) NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 200),
  message text CHECK (message IS NULL OR char_length(message) <= 1000),
  sequential boolean NOT NULL DEFAULT false,
  certificate_id uuid REFERENCES evidence_certificates(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','COMPLETED','DECLINED','CANCELLED')),
  signed_version_id uuid REFERENCES document_versions(id),
  signed_sha256 char(64),
  completed_at timestamptz,
  closed_reason text,
  closed_by_user_id uuid REFERENCES users(id),
  closed_at timestamptz,
  created_by_user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL AND signed_version_id IS NOT NULL AND signed_sha256 IS NOT NULL)),
  CHECK ((status IN ('DECLINED','CANCELLED')) = (closed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS signature_requests_matter_idx ON signature_requests (matter_id, created_at DESC);
CREATE INDEX IF NOT EXISTS signature_requests_document_idx ON signature_requests (document_id) WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS signature_signers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  matter_id uuid NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
  request_id uuid NOT NULL REFERENCES signature_requests(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 10),
  signer_kind text NOT NULL CHECK (signer_kind IN ('STAFF','CLIENT')),
  signer_user_id uuid NOT NULL REFERENCES users(id),
  display_name text NOT NULL,
  email text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SIGNED','DECLINED')),
  typed_name text,
  signature_png bytea,
  signed_sha256 char(64),
  auth_method text CHECK (auth_method IS NULL OR auth_method IN ('PORTAL_SIGN_IN','STAFF_AUTHENTICATOR')),
  consent_text text,
  ip_address text,
  user_agent text,
  acted_at timestamptz,
  decline_reason text,
  UNIQUE (request_id, position),
  UNIQUE (request_id, signer_user_id),
  CHECK (status <> 'SIGNED' OR (typed_name IS NOT NULL AND signed_sha256 IS NOT NULL AND auth_method IS NOT NULL
                                AND consent_text IS NOT NULL AND acted_at IS NOT NULL)),
  CHECK (status <> 'DECLINED' OR (acted_at IS NOT NULL AND char_length(coalesce(decline_reason, '')) >= 3)),
  CHECK (signature_png IS NULL OR octet_length(signature_png) <= 262144)
);
CREATE INDEX IF NOT EXISTS signature_signers_user_idx ON signature_signers (signer_user_id) WHERE status = 'PENDING';

-- True when the signed-in user is a signer on the request. SECURITY DEFINER
-- so portal policies can use it without recursing through RLS.
CREATE OR REPLACE FUNCTION is_signature_signer(p_request_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT app_user_id() IS NOT NULL AND EXISTS (
    SELECT 1 FROM signature_signers s WHERE s.request_id = p_request_id AND s.signer_user_id = app_user_id()
  );
$$;

-- A closed request never changes. Only the system completes a request.
CREATE OR REPLACE FUNCTION signature_requests_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  IF OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: a finished, declined or cancelled request cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.matter_id, NEW.document_id, NEW.source_version_id, NEW.source_sha256, NEW.title, NEW.message,
      NEW.sequential, NEW.certificate_id, NEW.created_by_user_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.matter_id, OLD.document_id, OLD.source_version_id, OLD.source_sha256, OLD.title, OLD.message,
      OLD.sequential, OLD.certificate_id, OLD.created_by_user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: what is being signed cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'COMPLETED' THEN
    IF app_mode() <> 'SYSTEM' THEN
      RAISE EXCEPTION 'SIGNATURE_CLOSED: only LegalOS completes a request' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM signature_signers s WHERE s.request_id = NEW.id AND s.status <> 'SIGNED') THEN
      RAISE EXCEPTION 'SIGNATURE_CLOSED: not everyone has signed' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS signature_requests_guard_trg ON signature_requests;
CREATE TRIGGER signature_requests_guard_trg BEFORE UPDATE ON signature_requests
  FOR EACH ROW EXECUTE FUNCTION signature_requests_guard();

-- A signer row is set once, by that signer, while the request is open.
CREATE OR REPLACE FUNCTION signature_signers_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  v_status text;
BEGIN
  SELECT status INTO v_status FROM signature_requests WHERE id = COALESCE(NEW.request_id, OLD.request_id);
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: signers cannot be removed; cancel the request' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING' THEN
      RAISE EXCEPTION 'SIGNATURE_CLOSED: a signer starts as pending' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF v_status IS DISTINCT FROM 'PENDING' OR OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: this signature cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.tenant_id, NEW.matter_id, NEW.request_id, NEW.position, NEW.signer_kind, NEW.signer_user_id, NEW.display_name, NEW.email)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.matter_id, OLD.request_id, OLD.position, OLD.signer_kind, OLD.signer_user_id, OLD.display_name, OLD.email) THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: the signer cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.signer_user_id IS DISTINCT FROM app_user_id() THEN
    RAISE EXCEPTION 'SIGNATURE_CLOSED: only the signer can sign or decline' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS signature_signers_guard_trg ON signature_signers;
CREATE TRIGGER signature_signers_guard_trg BEFORE INSERT OR UPDATE OR DELETE ON signature_signers
  FOR EACH ROW EXECUTE FUNCTION signature_signers_guard();

ALTER TABLE signature_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE signature_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS signature_requests_workspace ON signature_requests;
CREATE POLICY signature_requests_workspace ON signature_requests
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS signature_requests_portal ON signature_requests;
CREATE POLICY signature_requests_portal ON signature_requests
  FOR SELECT USING (app_mode() = 'PORTAL' AND can_portal_access_matter(matter_id) AND is_signature_signer(id));
DROP POLICY IF EXISTS signature_requests_portal_decline ON signature_requests;
CREATE POLICY signature_requests_portal_decline ON signature_requests
  FOR UPDATE USING (app_mode() = 'PORTAL' AND can_portal_access_matter(matter_id) AND is_signature_signer(id))
  WITH CHECK (app_mode() = 'PORTAL' AND status = 'DECLINED');
DROP POLICY IF EXISTS signature_requests_system ON signature_requests;
CREATE POLICY signature_requests_system ON signature_requests
  FOR ALL USING (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id())
  WITH CHECK (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());

ALTER TABLE signature_signers ENABLE ROW LEVEL SECURITY;
ALTER TABLE signature_signers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS signature_signers_workspace ON signature_signers;
CREATE POLICY signature_signers_workspace ON signature_signers
  FOR ALL USING (can_workspace_access_matter(tenant_id, matter_id))
  WITH CHECK (can_workspace_access_matter(tenant_id, matter_id));
DROP POLICY IF EXISTS signature_signers_portal ON signature_signers;
CREATE POLICY signature_signers_portal ON signature_signers
  FOR SELECT USING (app_mode() = 'PORTAL' AND can_portal_access_matter(matter_id) AND is_signature_signer(request_id));
DROP POLICY IF EXISTS signature_signers_portal_sign ON signature_signers;
CREATE POLICY signature_signers_portal_sign ON signature_signers
  FOR UPDATE USING (app_mode() = 'PORTAL' AND signer_user_id = app_user_id() AND can_portal_access_matter(matter_id))
  WITH CHECK (app_mode() = 'PORTAL' AND signer_user_id = app_user_id());
DROP POLICY IF EXISTS signature_signers_system ON signature_signers;
CREATE POLICY signature_signers_system ON signature_signers
  FOR SELECT USING (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());

-- Completing a request: LegalOS (SYSTEM mode) adds the signed PDF as the next
-- version of the same document, and nothing else.
DROP POLICY IF EXISTS documents_system_signature ON documents;
CREATE POLICY documents_system_signature ON documents
  FOR SELECT USING (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r WHERE r.document_id = documents.id AND r.status = 'PENDING')
  );
DROP POLICY IF EXISTS documents_system_signature_update ON documents;
CREATE POLICY documents_system_signature_update ON documents
  FOR UPDATE USING (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r WHERE r.document_id = documents.id AND r.status = 'PENDING')
  )
  WITH CHECK (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());
DROP POLICY IF EXISTS document_versions_system_signature ON document_versions;
CREATE POLICY document_versions_system_signature ON document_versions
  FOR SELECT USING (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r WHERE r.document_id = document_versions.document_id AND r.status = 'PENDING')
  );
DROP POLICY IF EXISTS document_versions_system_signature_insert ON document_versions;
CREATE POLICY document_versions_system_signature_insert ON document_versions
  FOR INSERT WITH CHECK (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r
                 WHERE r.document_id = document_versions.document_id
                   AND r.source_version_id = document_versions.parent_version_id
                   AND r.status = 'PENDING')
  );
-- A signed s.84 certificate becomes its signed copy.
DROP POLICY IF EXISTS evidence_certificates_system_signature ON evidence_certificates;
CREATE POLICY evidence_certificates_system_signature ON evidence_certificates
  FOR SELECT USING (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r WHERE r.certificate_id = evidence_certificates.id AND r.status = 'PENDING')
  );
DROP POLICY IF EXISTS evidence_certificates_system_signature_update ON evidence_certificates;
CREATE POLICY evidence_certificates_system_signature_update ON evidence_certificates
  FOR UPDATE USING (
    app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id()
    AND EXISTS (SELECT 1 FROM signature_requests r WHERE r.certificate_id = evidence_certificates.id AND r.status = 'PENDING')
  )
  WITH CHECK (app_mode() = 'SYSTEM' AND tenant_id = app_tenant_id());
`;
