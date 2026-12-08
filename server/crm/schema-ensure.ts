import { ensurePaymentLedgerSchema } from "./payment-ledger-schema";
import { ensureDocNumberUniqueIndexes } from "./doc-number";
import { pool } from "../db";
import { JOBCAM_DDL } from "../jobcam/schema";
import { LEADS_DDL } from "./leads-schema";
import { SALES_TAX_DDL } from "../sales-tax/schema";
import { PRICEBOOK_USAGE_DDL } from "./pricebook-usage";
import { ESTIMATE_OPTIONS_DDL } from "./estimate-options-schema";

// Idempotent schema setup for the CRM tenancy layer. Run on boot instead of
// db:push (the live DB has pre-existing drift that trips drizzle-kit). Every
// statement is IF NOT EXISTS so re-running on every restart is harmless.
export async function ensureCrmSchema(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_orgs (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL,
      legal_entity_name text,
      owner_user_id integer NOT NULL,
      email text,
      phone text,
      website text,
      logo_url text,
      address_line1 text,
      address_line2 text,
      city text,
      state text,
      postal_code text,
      country text DEFAULT 'US',
      timezone text DEFAULT 'America/Los_Angeles',
      license_number text,
      license_state text,
      industry text DEFAULT 'Construction & Remodeling',
      description text,
      invoice_footer text,
      estimate_footer text,
      terms_and_conditions text,
      warranty_text text,
      default_deposit_bps integer DEFAULT 0,
      currency text DEFAULT 'usd',
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_members (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      user_id integer,
      email text NOT NULL,
      role text NOT NULL DEFAULT 'field',
      status text NOT NULL DEFAULT 'active',
      display_name text,
      title text,
      phone text,
      avatar_url text,
      calendar_color text,
      hourly_cost_cents integer,
      permissions jsonb,
      last_active_at timestamp,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_invitations (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      email text NOT NULL,
      role text NOT NULL DEFAULT 'field',
      permissions jsonb,
      token text NOT NULL,
      invited_by_user_id integer,
      expires_at timestamp,
      accepted_at timestamp,
      revoked_at timestamp,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_orgs_owner_idx ON crm_orgs (owner_user_id);
    CREATE INDEX IF NOT EXISTS crm_members_org_idx ON crm_members (org_id);
    CREATE INDEX IF NOT EXISTS crm_members_user_idx ON crm_members (user_id);
    CREATE INDEX IF NOT EXISTS crm_invitations_org_idx ON crm_invitations (org_id);
  `);

  // ── Divisions: one company, several operating arms (WA HQ + FL) ──────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_divisions (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      name text NOT NULL,
      code text NOT NULL,
      email text,
      phone text,
      website text,
      address_line1 text,
      address_line2 text,
      city text,
      state text,
      postal_code text,
      license_number text,
      license_state text,
      is_headquarters boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_divisions_org_idx ON crm_divisions (org_id);
  `);

  // ── Entities: customers, projects, jobs, estimates ──────────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_customers (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      display_name text NOT NULL,
      first_name text, last_name text, company_name text,
      email text, phone text, alt_phone text,
      address_line1 text, address_line2 text, city text, state text, postal_code text,
      billing_same_as_service boolean NOT NULL DEFAULT true,
      billing_line1 text, billing_city text, billing_state text, billing_postal_code text,
      lead_source_id varchar, owner_member_id varchar,
      notes text, tags text[], custom_fields jsonb,
      follow_up_cadence_days integer, last_follow_up_at timestamp,
      portal_token text NOT NULL,
      portal_last_seen_at timestamp,
      archived_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_projects (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      number text, name text NOT NULL, description text,
      status text NOT NULL DEFAULT 'lead',
      address_line1 text, city text, state text, postal_code text,
      trades text[],
      project_manager_member_id varchar, sales_member_id varchar,
      contract_value_cents integer, budget_cents integer,
      start_date timestamp, target_end_date timestamp, completed_at timestamp,
      permit_portal_id integer, permit_number text, parcel_number text,
      custom_fields jsonb,
      stage_changed_at timestamp DEFAULT now(),
      archived_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_jobs (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      project_id varchar NOT NULL,
      name text NOT NULL, trade text, description text,
      status text NOT NULL DEFAULT 'unscheduled',
      assigned_member_ids text[],
      scheduled_start timestamp, scheduled_end timestamp,
      started_at timestamp, completed_at timestamp,
      custom_fields jsonb,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_estimates (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      project_id varchar,
      number text, title text NOT NULL DEFAULT 'Estimate',
      status text NOT NULL DEFAULT 'draft',
      intro_text text, terms_text text,
      subtotal_cents integer NOT NULL DEFAULT 0,
      discount_cents integer NOT NULL DEFAULT 0,
      tax_rate_bps integer NOT NULL DEFAULT 0,
      tax_cents integer NOT NULL DEFAULT 0,
      total_cents integer NOT NULL DEFAULT 0,
      deposit_cents integer,
      public_token text NOT NULL,
      sent_at timestamp, sent_to_email text,
      first_viewed_at timestamp, last_viewed_at timestamp,
      view_count integer NOT NULL DEFAULT 0,
      approved_at timestamp, declined_at timestamp, decline_reason text,
      signature_name text, signature_ip text, expires_at timestamp,
      created_by_member_id varchar, custom_fields jsonb,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_estimate_items (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      estimate_id varchar NOT NULL,
      sort_order integer NOT NULL DEFAULT 0,
      kind text NOT NULL DEFAULT 'labor',
      name text NOT NULL, description text,
      quantity_milli integer NOT NULL DEFAULT 1000,
      unit text,
      unit_price_cents integer NOT NULL DEFAULT 0,
      unit_cost_cents integer,
      taxable boolean NOT NULL DEFAULT true,
      hidden_from_client boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_estimate_events (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      estimate_id varchar NOT NULL,
      type text NOT NULL, actor text, ip text, user_agent text, meta jsonb,
      created_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_lead_sources (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      name text NOT NULL,
      active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_customers_org_idx ON crm_customers (org_id);
    CREATE INDEX IF NOT EXISTS crm_projects_org_idx ON crm_projects (org_id);
    CREATE INDEX IF NOT EXISTS crm_projects_customer_idx ON crm_projects (customer_id);
    CREATE INDEX IF NOT EXISTS crm_jobs_project_idx ON crm_jobs (project_id);
    CREATE INDEX IF NOT EXISTS crm_estimates_org_idx ON crm_estimates (org_id);
    CREATE INDEX IF NOT EXISTS crm_estimates_customer_idx ON crm_estimates (customer_id);
    CREATE INDEX IF NOT EXISTS crm_estimate_items_est_idx ON crm_estimate_items (estimate_id);
    CREATE INDEX IF NOT EXISTS crm_estimate_events_est_idx ON crm_estimate_events (estimate_id);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_customers_portal_token_uniq ON crm_customers (portal_token);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_estimates_public_token_uniq ON crm_estimates (public_token);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_payment_accounts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      provider text NOT NULL,
      external_account_id text NOT NULL,
      livemode boolean NOT NULL DEFAULT false,
      charges_enabled boolean NOT NULL DEFAULT false,
      ach_enabled boolean NOT NULL DEFAULT false,
      card_enabled boolean NOT NULL DEFAULT false,
      account_email text, business_name text, country text, default_currency text,
      refresh_token text, token_expires_at timestamp,
      connected_by_member_id varchar,
      last_checked_at timestamp, last_error text, disconnected_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_payments (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      estimate_id varchar, invoice_id varchar, project_id varchar,
      provider text NOT NULL, external_id text,
      purpose text NOT NULL DEFAULT 'deposit',
      amount_cents integer NOT NULL,
      currency text NOT NULL DEFAULT 'usd',
      method text,
      status text NOT NULL DEFAULT 'pending',
      application_fee_cents integer NOT NULL DEFAULT 0,
      failure_reason text, paid_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_payment_accounts_org_idx ON crm_payment_accounts (org_id);
    CREATE INDEX IF NOT EXISTS crm_payments_org_idx ON crm_payments (org_id);
    CREATE INDEX IF NOT EXISTS crm_payments_estimate_idx ON crm_payments (estimate_id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_invoices (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      customer_id varchar NOT NULL, project_id varchar, estimate_id varchar,
      number text, title text NOT NULL DEFAULT 'Invoice', status text NOT NULL DEFAULT 'draft',
      subtotal_cents integer NOT NULL DEFAULT 0, discount_cents integer NOT NULL DEFAULT 0,
      tax_rate_bps integer NOT NULL DEFAULT 0, tax_cents integer NOT NULL DEFAULT 0,
      total_cents integer NOT NULL DEFAULT 0, paid_cents integer NOT NULL DEFAULT 0,
      retainage_bps integer NOT NULL DEFAULT 0, retainage_cents integer NOT NULL DEFAULT 0,
      due_at timestamp, public_token text NOT NULL, sent_at timestamp, sent_to_email text,
      first_viewed_at timestamp, view_count integer NOT NULL DEFAULT 0,
      paid_at timestamp, voided_at timestamp, notes text, custom_fields jsonb,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_invoice_items (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      invoice_id varchar NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      kind text NOT NULL DEFAULT 'labor', name text NOT NULL, description text,
      quantity_milli integer NOT NULL DEFAULT 1000, unit text,
      unit_price_cents integer NOT NULL DEFAULT 0, cost_code_id varchar,
      taxable boolean NOT NULL DEFAULT true, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_cost_codes (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      code text NOT NULL, name text NOT NULL, division text,
      active boolean NOT NULL DEFAULT true, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_phases (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, name text NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      start_date timestamp, end_date timestamp, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_budget_lines (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, phase_id varchar, cost_code_id varchar NOT NULL,
      budget_cents integer NOT NULL DEFAULT 0, notes text,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_commitments (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, cost_code_id varchar,
      type text NOT NULL DEFAULT 'purchase_order', number text, vendor_name text,
      supplier text, description text, amount_cents integer NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'open', external_order_id text, ordered_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_cost_entries (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, cost_code_id varchar, commitment_id varchar,
      source text NOT NULL DEFAULT 'vendor_bill', vendor_name text, member_id varchar,
      description text, amount_cents integer NOT NULL DEFAULT 0, hours_milli integer,
      incurred_on timestamp DEFAULT now(), created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_appointments (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar, job_id varchar, customer_id varchar, created_by_member_id varchar,
      title text NOT NULL, notes text, crew_notes text,
      status text NOT NULL DEFAULT 'scheduled',
      starts_at timestamp NOT NULL, ends_at timestamp,
      all_day boolean NOT NULL DEFAULT false, arrival_window_minutes integer,
      dispatched_member_ids text[], on_my_way_at timestamp, started_at timestamp,
      completed_at timestamp, created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_change_orders (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, customer_id varchar NOT NULL,
      number text, title text NOT NULL, description text,
      status text NOT NULL DEFAULT 'draft', amount_cents integer NOT NULL DEFAULT 0,
      cost_cents integer, schedule_impact_days integer NOT NULL DEFAULT 0,
      cost_code_id varchar, public_token text NOT NULL, sent_at timestamp,
      first_viewed_at timestamp, approved_at timestamp, declined_at timestamp,
      signature_name text, created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_punch_items (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, title text NOT NULL, description text, location text,
      status text NOT NULL DEFAULT 'open', assigned_member_id varchar,
      due_at timestamp, completed_at timestamp, photo_urls text[],
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_daily_logs (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, log_date timestamp NOT NULL, author_member_id varchar,
      weather text, temp_f integer, crew_count integer, hours_milli integer,
      work_completed text, delays text, visitors text, safety_notes text,
      photo_urls text[], created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_selections (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar NOT NULL, category text, name text NOT NULL, description text,
      status text NOT NULL DEFAULT 'pending', allowance_cents integer NOT NULL DEFAULT 0,
      chosen_option_name text, actual_cents integer, due_at timestamp, decided_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_estimate_options (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      estimate_id varchar NOT NULL, name text NOT NULL, tier integer NOT NULL DEFAULT 1,
      description text, recommended boolean NOT NULL DEFAULT false,
      show_total boolean NOT NULL DEFAULT true,
      subtotal_cents integer NOT NULL DEFAULT 0, total_cents integer NOT NULL DEFAULT 0,
      items jsonb,
      selected_at timestamp, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_api_keys (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      name text NOT NULL, key_hash text NOT NULL, key_prefix text NOT NULL,
      scopes text[], created_by_member_id varchar, last_used_at timestamp,
      revoked_at timestamp, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_webhooks (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      url text NOT NULL, secret text NOT NULL, events text[],
      active boolean NOT NULL DEFAULT true, last_status integer,
      last_attempt_at timestamp, failure_count integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now());

    CREATE INDEX IF NOT EXISTS crm_invoices_org_idx ON crm_invoices (org_id);
    CREATE INDEX IF NOT EXISTS crm_invoices_project_idx ON crm_invoices (project_id);
    CREATE INDEX IF NOT EXISTS crm_budget_project_idx ON crm_budget_lines (project_id);
    CREATE INDEX IF NOT EXISTS crm_commitments_project_idx ON crm_commitments (project_id);
    CREATE INDEX IF NOT EXISTS crm_cost_entries_project_idx ON crm_cost_entries (project_id);
    CREATE INDEX IF NOT EXISTS crm_appointments_org_start_idx ON crm_appointments (org_id, starts_at);
    CREATE INDEX IF NOT EXISTS crm_change_orders_project_idx ON crm_change_orders (project_id);
    CREATE INDEX IF NOT EXISTS crm_punch_project_idx ON crm_punch_items (project_id);
    CREATE INDEX IF NOT EXISTS crm_daily_logs_project_idx ON crm_daily_logs (project_id);
    CREATE INDEX IF NOT EXISTS crm_selections_project_idx ON crm_selections (project_id);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_invoices_token_uniq ON crm_invoices (public_token);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_change_orders_token_uniq ON crm_change_orders (public_token);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_api_keys_hash_uniq ON crm_api_keys (key_hash);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_cost_codes_org_code_uniq ON crm_cost_codes (org_id, code);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_budget_line_uniq ON crm_budget_lines (project_id, cost_code_id, coalesce(phase_id,''));
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_pb_categories (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      parent_id varchar, name text NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_labor_rates (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      name text NOT NULL, hourly_cost_cents integer NOT NULL DEFAULT 0,
      hourly_price_cents integer NOT NULL DEFAULT 0,
      is_default boolean NOT NULL DEFAULT false, active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_materials (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      category_id varchar, name text NOT NULL, sku text, description text,
      unit text NOT NULL DEFAULT 'ea',
      cost_cents integer NOT NULL DEFAULT 0, price_cents integer NOT NULL DEFAULT 0,
      waste_factor_bps integer NOT NULL DEFAULT 0, taxable boolean NOT NULL DEFAULT true,
      supplier text, supplier_sku text, image_url text,
      active boolean NOT NULL DEFAULT true, cost_updated_at timestamp,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_items (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      category_id varchar, code text, name text NOT NULL, description text,
      unit text NOT NULL DEFAULT 'ea', pricing_mode text NOT NULL DEFAULT 'computed',
      flat_price_cents integer, flat_cost_cents integer, percent_bps integer,
      rate_cents_per_sqft integer, sqft_metric text,
      qty_formula text, placeholders jsonb,
      markup_bps integer NOT NULL DEFAULT 0, min_charge_cents integer,
      taxable boolean NOT NULL DEFAULT true, cost_code_id varchar,
      active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_item_parts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      item_id varchar NOT NULL, sort_order integer NOT NULL DEFAULT 0,
      material_id varchar, labor_rate_id varchar,
      quantity_milli integer NOT NULL DEFAULT 1000, hours_milli integer,
      qty_formula text, notes text, created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_item_accessories (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      item_id varchar NOT NULL, accessory_item_id varchar NOT NULL,
      default_included boolean NOT NULL DEFAULT false, sort_order integer NOT NULL DEFAULT 0);

    CREATE TABLE IF NOT EXISTS crm_pb_packages (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      name text NOT NULL, tier integer NOT NULL DEFAULT 1, description text,
      category_id varchar, active boolean NOT NULL DEFAULT true,
      created_at timestamp DEFAULT now());

    CREATE TABLE IF NOT EXISTS crm_pb_package_items (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      package_id varchar NOT NULL, item_id varchar NOT NULL,
      quantity_milli integer NOT NULL DEFAULT 1000, sort_order integer NOT NULL DEFAULT 0);

    CREATE INDEX IF NOT EXISTS crm_pb_materials_org_idx ON crm_pb_materials (org_id);
    CREATE INDEX IF NOT EXISTS crm_pb_items_org_idx ON crm_pb_items (org_id);
    CREATE INDEX IF NOT EXISTS crm_pb_item_parts_item_idx ON crm_pb_item_parts (item_id);
    CREATE INDEX IF NOT EXISTS crm_pb_pkg_items_idx ON crm_pb_package_items (package_id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_measurements (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(), org_id varchar NOT NULL,
      project_id varchar, customer_id varchar,
      provider text NOT NULL DEFAULT 'manual', status text NOT NULL DEFAULT 'draft',
      external_id text,
      address_line1 text, city text, state text, postal_code text,
      squares_milli integer, roof_area_sf_milli integer, wall_area_sf_milli integer,
      ridge_lf_milli integer, hip_lf_milli integer, valley_lf_milli integer,
      eave_lf_milli integer, rake_lf_milli integer, perimeter_lf_milli integer,
      predominant_pitch text, stories integer, facet_count integer,
      waste_suggestion_bps integer,
      raw_payload jsonb, report_url text,
      requested_by_member_id varchar, requested_at timestamp, completed_at timestamp,
      failure_reason text,
      created_at timestamp DEFAULT now(), updated_at timestamp DEFAULT now());

    CREATE INDEX IF NOT EXISTS crm_measurements_project_idx ON crm_measurements (project_id);
    CREATE INDEX IF NOT EXISTS crm_measurements_ext_idx ON crm_measurements (provider, external_id);
  `);

  // Additive columns for installs created before the column existed.
  await pool.query(`
    ALTER TABLE crm_orgs ADD COLUMN IF NOT EXISTS onboarding_dismissed_at timestamp;
    ALTER TABLE crm_orgs ADD COLUMN IF NOT EXISTS custom_fields jsonb;
    ALTER TABLE crm_appointments ADD COLUMN IF NOT EXISTS created_by_member_id varchar;
    -- Scheduled bids (server/crm/bid-schedule.ts): the kind, and the once-only stamps of the 30-minute reminder text
    -- and the client's confirmation email.
    ALTER TABLE crm_appointments ADD COLUMN IF NOT EXISTS kind text;
    ALTER TABLE crm_appointments ADD COLUMN IF NOT EXISTS reminder_sent_at timestamp;
    ALTER TABLE crm_appointments ADD COLUMN IF NOT EXISTS confirmation_sent_at timestamp;
    ALTER TABLE crm_payments ADD COLUMN IF NOT EXISTS invoice_id varchar;
    ALTER TABLE crm_payments ADD COLUMN IF NOT EXISTS note text;
    ALTER TABLE crm_payments ADD COLUMN IF NOT EXISTS receipt_number text;
    CREATE UNIQUE INDEX IF NOT EXISTS crm_payments_receipt_number_uniq ON crm_payments (org_id, receipt_number) WHERE receipt_number IS NOT NULL;
    ALTER TABLE crm_projects ADD COLUMN IF NOT EXISTS division_id varchar;
    ALTER TABLE crm_members ADD COLUMN IF NOT EXISTS division_id varchar;
    ALTER TABLE crm_invitations ADD COLUMN IF NOT EXISTS division_id varchar;
    -- Per-customer follow-up cadence (weekly/biweekly "who do I call" list).
    ALTER TABLE crm_customers ADD COLUMN IF NOT EXISTS follow_up_cadence_days integer;
    ALTER TABLE crm_customers ADD COLUMN IF NOT EXISTS last_follow_up_at timestamp;
    -- SMS consent (carrier compliance): when the member first agreed to
    -- account-notification texts, and on which phone.
    ALTER TABLE crm_members ADD COLUMN IF NOT EXISTS sms_consent_at timestamp;
    ALTER TABLE crm_members ADD COLUMN IF NOT EXISTS sms_consent_phone text;
    CREATE INDEX IF NOT EXISTS crm_members_division_idx ON crm_members (division_id);
    CREATE INDEX IF NOT EXISTS crm_projects_division_idx ON crm_projects (division_id);
  `);

  // Backfill created_by_member_id for visits booked before the column existed.
  // The team activity feed logged "scheduled <title>" with the booking member at
  // the moment of creation, so match on org + title + a 2-minute window around
  // created_at. Best effort and idempotent: rows with no match stay NULL (they
  // appear on "Everyone's calendar" only).
  await pool.query(`
    UPDATE crm_appointments a SET created_by_member_id = t.member_id
    FROM (
      SELECT DISTINCT ON (a2.id) a2.id, act.member_id
      FROM crm_appointments a2
      JOIN crm_team_activity act
        ON act.org_id = a2.org_id
       AND act.type = 'appointmentScheduled'
       AND act.title = 'scheduled ' || a2.title
       AND act.member_id IS NOT NULL
       AND act.created_at BETWEEN a2.created_at - interval '2 minutes' AND a2.created_at + interval '2 minutes'
      WHERE a2.created_by_member_id IS NULL
      ORDER BY a2.id, abs(extract(epoch from (act.created_at - a2.created_at)))
    ) t
    WHERE a.id = t.id AND a.created_by_member_id IS NULL;
  `);

  // ── SMS opt-out suppression (STOP/START) ─────────────────────────────────
  // Carrier-required: a STOP to any of our numbers suppresses that phone until
  // START clears it. org_id '*' = the shared platform number (a STOP there
  // opts the phone out platform-wide — the carrier sees one sender).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_sms_optouts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      phone text NOT NULL,
      reason text,
      created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS crm_sms_optouts_org_phone_idx
      ON crm_sms_optouts (org_id, phone);
  `);

  // ── Optional discounts + sales tax by city ───────────────────────────────
  // Org fallback rate, per-division override bag (custom_fields->taxRates),
  // the approval-time totals, and the offers table itself.
  await pool.query(`
    ALTER TABLE crm_orgs ADD COLUMN IF NOT EXISTS default_tax_rate_bps integer;
    -- Widen only; stored rates and document totals are never recomputed.
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'crm_estimates' AND column_name = 'tax_rate_bps' AND data_type = 'integer') THEN
        ALTER TABLE crm_estimates ALTER COLUMN tax_rate_bps TYPE numeric(8,2);
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'crm_invoices' AND column_name = 'tax_rate_bps' AND data_type = 'integer') THEN
        ALTER TABLE crm_invoices ALTER COLUMN tax_rate_bps TYPE numeric(8,2);
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'crm_orgs' AND column_name = 'default_tax_rate_bps' AND data_type = 'integer') THEN
        ALTER TABLE crm_orgs ALTER COLUMN default_tax_rate_bps TYPE numeric(8,2);
      END IF;
    END $$;
    ALTER TABLE crm_divisions ADD COLUMN IF NOT EXISTS custom_fields jsonb;
    ALTER TABLE crm_divisions ADD COLUMN IF NOT EXISTS website text;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS approved_total_cents integer;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS selected_discounts jsonb;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS division_id varchar;
    -- Division workspaces: the member's remembered workspace and a client's own division.
    ALTER TABLE crm_members ADD COLUMN IF NOT EXISTS active_division_id varchar;
    ALTER TABLE crm_customers ADD COLUMN IF NOT EXISTS division_id varchar;
    CREATE INDEX IF NOT EXISTS crm_customers_division_idx ON crm_customers (division_id);
    CREATE INDEX IF NOT EXISTS crm_estimates_division_idx ON crm_estimates (division_id);
    -- Document defaults snapshot (server/crm/doc-defaults.ts).
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS footer_text text;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS warranty_text text;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS company_terms_text text;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS deposit_bps integer;
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS defaults_snapshot_at timestamp;
    -- The bid headline as copied on at creation (shared/bid-headline.ts); never backfilled.
    ALTER TABLE crm_estimates ADD COLUMN IF NOT EXISTS bid_headline jsonb;
    ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS footer_text text;
    ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS warranty_text text;
    ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS terms_text text;
    ALTER TABLE crm_invoices ADD COLUMN IF NOT EXISTS defaults_snapshot_at timestamp;
    ALTER TABLE crm_pb_items ADD COLUMN IF NOT EXISTS custom_fields jsonb;
    ALTER TABLE crm_pb_materials ADD COLUMN IF NOT EXISTS custom_fields jsonb;
    -- per_sqft pricing mode (Quick Bid): rate per sq ft + which measurement
    -- metric supplies the quantity.
    ALTER TABLE crm_pb_items ADD COLUMN IF NOT EXISTS rate_cents_per_sqft integer;
    ALTER TABLE crm_pb_items ADD COLUMN IF NOT EXISTS sqft_metric text;
    -- Client-selectable scopes: an option carrying its own line items is a
    -- checkbox on the public estimate page (server/crm/portal.ts select-options).
    ALTER TABLE crm_estimate_options ADD COLUMN IF NOT EXISTS items jsonb;

    CREATE TABLE IF NOT EXISTS crm_estimate_discounts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      estimate_id varchar NOT NULL,
      code text NOT NULL,
      label text NOT NULL,
      percent_bps integer NOT NULL,
      conditions text,
      enabled boolean NOT NULL DEFAULT true,
      sort_order integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_estimate_discounts_est_idx ON crm_estimate_discounts (estimate_id);
  `);

  // Document defaults snapshot backfill — UNSENT DRAFTS ONLY. A draft has never
  // been in a client's hands, so it takes today's Settings text and keeps it
  // from now on. Anything sent, viewed, signed, paid or voided is left with no
  // snapshot and keeps printing live Settings exactly as before. Idempotent:
  // only rows still without a snapshot are touched. The deposit is not
  // backfilled — an existing draft's numbers never change behind its author.
  try {
    await backfillDocDefaultsSnapshots(pool);
  } catch (e: any) {
    console.warn("[crm] document defaults backfill skipped:", e?.message || e);
  }

  // ── Client engagement sessions (public estimate/invoice dwell time) ──────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_engagement_sessions (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      doc_type text NOT NULL,
      doc_id varchar NOT NULL,
      started_at timestamp DEFAULT now(),
      last_ping_at timestamp DEFAULT now(),
      duration_secs integer NOT NULL DEFAULT 0,
      ip text,
      user_agent text,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_engagement_doc_idx ON crm_engagement_sessions (doc_type, doc_id);
    CREATE INDEX IF NOT EXISTS crm_engagement_org_idx ON crm_engagement_sessions (org_id);

    CREATE TABLE IF NOT EXISTS crm_engagement_events (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      session_id varchar NOT NULL,
      doc_type text NOT NULL,
      doc_id varchar NOT NULL,
      name text NOT NULL,
      key text,
      detail jsonb,
      t_ms integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_engagement_events_session_idx ON crm_engagement_events (session_id);
    CREATE INDEX IF NOT EXISTS crm_engagement_events_doc_idx ON crm_engagement_events (org_id, doc_type, doc_id);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_engagement_events_total_uniq ON crm_engagement_events (session_id, name, key) WHERE key IS NOT NULL;
  `);

  // ── Homeowner client portal: magic-link tokens + sessions ────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_client_tokens (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash text NOT NULL,
      customer_ids jsonb NOT NULL,
      email text NOT NULL,
      expires_at timestamp NOT NULL,
      used_at timestamp,
      created_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_client_sessions (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      token_hash text NOT NULL,
      customer_ids jsonb NOT NULL,
      expires_at timestamp NOT NULL,
      created_at timestamp DEFAULT now(),
      last_seen_at timestamp
    );

    CREATE UNIQUE INDEX IF NOT EXISTS crm_client_tokens_hash_uniq ON crm_client_tokens (token_hash);
    CREATE UNIQUE INDEX IF NOT EXISTS crm_client_sessions_hash_uniq ON crm_client_sessions (token_hash);
  `);

  // ── Platform beta invites + the beta flag on users ───────────────────────
  // users predates the CRM ensure layer, so its additive column lives here
  // with the rest of the IF NOT EXISTS boot DDL.
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS beta_at timestamp;

    CREATE TABLE IF NOT EXISTS crm_beta_invites (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL,
      token_hash text NOT NULL,
      invited_by_user_id integer,
      expires_at timestamp NOT NULL,
      accepted_at timestamp,
      created_at timestamp DEFAULT now()
    );
  `);

  // ── Client portal v2: attachments + homeowner comments ───────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_attachments (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      kind text NOT NULL,
      ref_id varchar,
      file_name text NOT NULL,
      mime text NOT NULL,
      size_bytes integer NOT NULL,
      storage_path text NOT NULL,
      created_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_client_comments (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      body text NOT NULL,
      created_at timestamp DEFAULT now(),
      read_at timestamp
    );

    CREATE INDEX IF NOT EXISTS crm_attachments_org_idx ON crm_attachments (org_id);
    CREATE INDEX IF NOT EXISTS crm_attachments_ref_idx ON crm_attachments (kind, ref_id);
    -- The photo library (server/crm/photo-library.ts) lists an org's photos newest first.
    CREATE INDEX IF NOT EXISTS crm_attachments_org_kind_created_idx ON crm_attachments (org_id, kind, created_at DESC);
    CREATE INDEX IF NOT EXISTS crm_client_comments_customer_idx ON crm_client_comments (customer_id);
    CREATE INDEX IF NOT EXISTS crm_client_comments_org_idx ON crm_client_comments (org_id);
    -- Additive columns, after the CREATE: they used to sit in the "additive columns" block above, which
    -- runs first and would fail on a fresh database (the table did not exist yet).
    ALTER TABLE crm_client_comments ADD COLUMN IF NOT EXISTS author_member_id varchar;
    ALTER TABLE crm_client_comments ADD COLUMN IF NOT EXISTS estimate_id varchar;
    ALTER TABLE crm_client_comments ADD COLUMN IF NOT EXISTS to_member_id varchar;
    -- Who added the file (actor attribution): a team member, or a label for client/system sources
    -- ("Carley Geiss", "HOVER import", "System"). Both null on rows from before this was recorded.
    ALTER TABLE crm_attachments ADD COLUMN IF NOT EXISTS uploaded_by_member_id varchar;
    ALTER TABLE crm_attachments ADD COLUMN IF NOT EXISTS uploaded_by_label text;
    ALTER TABLE crm_attachments ADD COLUMN IF NOT EXISTS uploaded_by_kind text;
  `);

  // ── HOVER job notes in the client's Notes (server/crm/hover-notes.ts) ─────
  // The source label + HOVER's writer on the note, and the HOVER note id → note row link that keeps the import
  // idempotent. Its own statement, so it never rides on (or rolls back with) the larger blocks around it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_customer_notes (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      author_member_id varchar,
      body text NOT NULL,
      created_at timestamp DEFAULT now()
    );
    ALTER TABLE crm_customer_notes ADD COLUMN IF NOT EXISTS source text;
    ALTER TABLE crm_customer_notes ADD COLUMN IF NOT EXISTS source_author text;
    CREATE TABLE IF NOT EXISTS crm_hover_note_links (
      org_id varchar NOT NULL,
      hover_note_id text NOT NULL,
      hover_job_id text NOT NULL,
      note_id varchar NOT NULL,
      hover_updated_at text,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now(),
      PRIMARY KEY (org_id, hover_note_id)
    );
  `);

  // ── Client 360: contractor notes + financing click log ───────────────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_customer_notes (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      author_member_id varchar,
      body text NOT NULL,
      created_at timestamp DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS crm_finance_clicks (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      label text NOT NULL,
      url text NOT NULL,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_customer_notes_customer_idx ON crm_customer_notes (customer_id);
    CREATE INDEX IF NOT EXISTS crm_customer_notes_org_idx ON crm_customer_notes (org_id);
    CREATE INDEX IF NOT EXISTS crm_finance_clicks_customer_idx ON crm_finance_clicks (customer_id);
    CREATE INDEX IF NOT EXISTS crm_finance_clicks_org_idx ON crm_finance_clicks (org_id);

    -- Client self-estimate: the "call them about it" task + the interest trail index.
    CREATE TABLE IF NOT EXISTS crm_tasks (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar,
      estimate_id varchar,
      related_estimate_id varchar,
      division_id varchar,
      assigned_member_id varchar,
      source text NOT NULL,
      title text NOT NULL,
      body text,
      due_at timestamp,
      done_at timestamp,
      done_by_member_id varchar,
      meta jsonb,
      created_at timestamp DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS crm_tasks_org_open_idx ON crm_tasks (org_id) WHERE done_at IS NULL;
    CREATE INDEX IF NOT EXISTS crm_tasks_customer_idx ON crm_tasks (customer_id);
    ALTER TABLE crm_tasks ADD COLUMN IF NOT EXISTS idempotency_key text;
    CREATE UNIQUE INDEX IF NOT EXISTS crm_tasks_idempotency_uq ON crm_tasks (org_id, estimate_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS crm_estimate_events_interest_idx ON crm_estimate_events (estimate_id, type)
      WHERE type LIKE 'interest\\_%';
    -- The "call the client to schedule the start date" reminder (server/crm/job-stage-auto.ts): one open task per
    -- project; the task carries no estimate, so the idempotency index above does not cover it.
    CREATE INDEX IF NOT EXISTS crm_tasks_source_open_idx ON crm_tasks (org_id, source) WHERE done_at IS NULL;

    -- Punch list & final walkthrough (shared/punch-list.ts): one row per scope of the approved work.
    CREATE TABLE IF NOT EXISTS crm_punch_scopes (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      project_id varchar NOT NULL,
      scope text NOT NULL,
      label text NOT NULL,
      items jsonb NOT NULL DEFAULT '[]'::jsonb,
      sort_order integer NOT NULL DEFAULT 0,
      walkthrough_done_at timestamp,
      walkthrough_done_by_member_id varchar,
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS crm_punch_scopes_project_scope_uq ON crm_punch_scopes (project_id, scope);
    CREATE INDEX IF NOT EXISTS crm_punch_scopes_org_idx ON crm_punch_scopes (org_id);

    -- Job flow (shared/job-flow.ts): a project's custom phase, and the once-per-phase guard for phase alerts.
    ALTER TABLE crm_projects ADD COLUMN IF NOT EXISTS stage_key text;
    CREATE TABLE IF NOT EXISTS crm_stage_alerts (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      project_id varchar NOT NULL,
      phase_key text NOT NULL,
      created_at timestamp DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS crm_stage_alerts_project_phase_uq ON crm_stage_alerts (project_id, phase_key);
    CREATE INDEX IF NOT EXISTS crm_stage_alerts_org_idx ON crm_stage_alerts (org_id);

    -- Review pipeline (server/crm/review-pipeline.ts): the won-job clients the owner set aside ("Not now").
    CREATE TABLE IF NOT EXISTS crm_review_pipeline (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      customer_id varchar NOT NULL,
      dismissed_at timestamp NOT NULL DEFAULT now(),
      dismissed_by_member_id varchar
    );
    CREATE UNIQUE INDEX IF NOT EXISTS crm_review_pipeline_customer_uq ON crm_review_pipeline (org_id, customer_id);
    ALTER TABLE crm_review_pipeline ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'dismissed';
    CREATE INDEX IF NOT EXISTS review_requests_crm_customer_idx ON review_requests (crm_org_id, crm_customer_id);
  `);

  // ── Accountability: org-wide activity log (who did what, when) ───────────
  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_activity_log (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      actor_member_id varchar,
      actor_label text NOT NULL,
      action text NOT NULL,
      entity_type text,
      entity_id varchar,
      customer_id varchar,
      meta jsonb,
      created_at timestamp DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS crm_activity_log_customer_idx ON crm_activity_log (org_id, customer_id);
    CREATE INDEX IF NOT EXISTS crm_activity_log_actor_idx ON crm_activity_log (org_id, actor_member_id);
    CREATE INDEX IF NOT EXISTS crm_activity_log_created_idx ON crm_activity_log (org_id, created_at);
  `);

  // Constraints are added separately: they are not IF NOT EXISTS in older
  // Postgres, so each is guarded and allowed to fail benignly if present.
  const guarded = [
    `CREATE UNIQUE INDEX IF NOT EXISTS crm_beta_invites_hash_uniq ON crm_beta_invites (token_hash)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS crm_members_org_email_uniq ON crm_members (org_id, lower(email))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS crm_invitations_token_uniq ON crm_invitations (token)`,
    // One pending invite per email per org; accepted/revoked rows are excluded
    // so an ex-member can always be re-invited.
    `CREATE UNIQUE INDEX IF NOT EXISTS crm_invitations_pending_uniq
       ON crm_invitations (org_id, lower(email))
       WHERE accepted_at IS NULL AND revoked_at IS NULL`,
    // Division codes are per-org unique ("WA" means one thing inside one org).
    `CREATE UNIQUE INDEX IF NOT EXISTS crm_divisions_org_code_uniq
       ON crm_divisions (org_id, lower(code))`,
  ];
  for (const stmt of guarded) {
    try {
      await pool.query(stmt);
    } catch (e: any) {
      console.warn("[crm] index skipped:", e?.message || e);
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS crm_notifications (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      member_id varchar NOT NULL,
      type text NOT NULL,
      title text NOT NULL,
      body text,
      link text,
      read_at timestamp,
      created_at timestamp DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS crm_notifications_member_idx
      ON crm_notifications (member_id, read_at, created_at DESC);

    CREATE TABLE IF NOT EXISTS crm_team_activity (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id varchar NOT NULL,
      member_id varchar,
      actor_label text,
      type text NOT NULL,
      title text NOT NULL,
      link text,
      created_at timestamp DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS crm_team_activity_org_idx
      ON crm_team_activity (org_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS ch_analytics_events (
      id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
      visitor_id varchar NOT NULL,
      user_id integer,
      type text NOT NULL DEFAULT 'pageview',
      path text NOT NULL,
      referrer text,
      ip text,
      user_agent text,
      created_at timestamp DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ch_analytics_time_idx ON ch_analytics_events (created_at DESC);
    CREATE INDEX IF NOT EXISTS ch_analytics_visitor_idx ON ch_analytics_events (visitor_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS crm_notifications_org_idx ON crm_notifications (org_id);
  `);

  // SKU numbers: every price-book item carries a per-org sequential number
  // (1, 2, 3…) unless the org typed a custom code. Idempotent — only fills
  // NULL/blank codes, and numbering continues after the org's highest existing
  // numeric code so re-runs and later inserts never collide. The {1,9} digit
  // bound keeps a 60-char digit string from overflowing ::int.
  try {
    await pool.query(`
      WITH maxn AS (
        SELECT org_id, MAX(code::int) AS n
        FROM crm_pb_items
        WHERE code ~ '^[0-9]{1,9}$'
        GROUP BY org_id
      ),
      todo AS (
        SELECT id, org_id,
               ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY created_at, id) AS rn
        FROM crm_pb_items
        WHERE (code IS NULL OR btrim(code) = '')
          AND NOT coalesce((to_jsonb(crm_pb_items)->>'is_stock')::boolean, false)
      )
      UPDATE crm_pb_items i
      SET code = (COALESCE(m.n, 0) + t.rn)::text
      FROM todo t
      LEFT JOIN maxn m ON m.org_id = t.org_id
      WHERE i.id = t.id
    `);
  } catch (e: any) {
    console.warn("[crm] sku backfill skipped:", e?.message || e);
  }
  // A true default labels existing rows atomically; future hand-made items default to false.
  // The column's presence is the migration marker, so restarts never relabel custom items.
  await pool.query(`
    DO $$ BEGIN
      LOCK TABLE crm_pb_items IN ACCESS EXCLUSIVE MODE;
      IF NOT EXISTS (SELECT 1 FROM pg_attribute
        WHERE attrelid = 'crm_pb_items'::regclass AND attname = 'is_stock' AND NOT attisdropped) THEN
        ALTER TABLE crm_pb_items ADD COLUMN is_stock boolean NOT NULL DEFAULT true;
        ALTER TABLE crm_pb_items ALTER COLUMN is_stock SET DEFAULT false;
      END IF;
    END $$;
  `);
  await ensurePaymentLedgerSchema();

  // JobCam (job-site photos/video): media, tags, uploads, share links, the
  // org storage meter and the reserved phase B–D tables (server/jobcam/schema.ts).
  for (const stmt of JOBCAM_DDL) await pool.query(stmt);

  // Leads: every intake in one list (/crm/leads; server/crm/leads.ts).
  for (const stmt of LEADS_DDL) await pool.query(stmt);

  // Official sales-tax rate tables the estimate tax resolver reads (server/sales-tax/, crm/tax.ts).
  for (const stmt of SALES_TAX_DDL) await pool.query(stmt);

  // Price-book memory: which item a line came from, use counts and last-billed prices (pricebook-usage.ts).
  for (const stmt of PRICEBOOK_USAGE_DDL) await pool.query(stmt);

  // Estimate options as tabs (Option 1, cancel option) and estimate templates (estimate-options.ts).
  for (const stmt of ESTIMATE_OPTIONS_DDL) await pool.query(stmt);

  // Schema backstop for document numbers: UNIQUE (org_id, number) on every
  // numbered table. Guarded — an existing index is left alone, and a table
  // that still repeats a number is skipped with a log line naming a few of
  // the repeats (existing documents are never renumbered here); the index is
  // added on the first boot after they are resolved. Each table is handled
  // on its own, so one failure never blocks the CRM from starting.
  try {
    await ensureDocNumberUniqueIndexes(pool);
  } catch (e: any) {
    console.warn("[crm] doc-number unique indexes skipped:", e?.message || e);
  }
}

/** The unsent-draft snapshot backfill (exported for tests). */
export async function backfillDocDefaultsSnapshots(q: { query: (sql: string) => Promise<any> }): Promise<void> {
  await q.query(`
    UPDATE crm_estimates e
    SET footer_text = CASE WHEN btrim(coalesce(o.estimate_footer, '')) = '' THEN NULL ELSE o.estimate_footer END,
        warranty_text = CASE WHEN btrim(coalesce(o.warranty_text, '')) = '' THEN NULL ELSE o.warranty_text END,
        company_terms_text = CASE WHEN btrim(coalesce(o.terms_and_conditions, '')) = '' THEN NULL ELSE o.terms_and_conditions END,
        defaults_snapshot_at = now()
    FROM crm_orgs o
    WHERE o.id = e.org_id
      AND e.defaults_snapshot_at IS NULL
      AND e.status = 'draft' AND e.sent_at IS NULL
      AND e.approved_at IS NULL AND e.declined_at IS NULL
  `);
  await q.query(`
    UPDATE crm_invoices i
    SET footer_text = CASE WHEN btrim(coalesce(o.invoice_footer, '')) = '' THEN NULL ELSE o.invoice_footer END,
        warranty_text = CASE WHEN btrim(coalesce(o.warranty_text, '')) = '' THEN NULL ELSE o.warranty_text END,
        terms_text = CASE WHEN btrim(coalesce(o.terms_and_conditions, '')) = '' THEN NULL ELSE o.terms_and_conditions END,
        defaults_snapshot_at = now()
    FROM crm_orgs o
    WHERE o.id = i.org_id
      AND i.defaults_snapshot_at IS NULL
      AND i.status = 'draft' AND i.sent_at IS NULL
      AND i.voided_at IS NULL AND i.paid_at IS NULL AND COALESCE(i.paid_cents, 0) = 0
  `);
}
