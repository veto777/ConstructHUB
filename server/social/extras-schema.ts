/**
 * Tables and columns for the composer's writing help, the CSV import and outbound webhooks (./writer.ts,
 * ./webhooks.ts). Idempotent and additive, run from ./schema.ts ensureSocialSchema. Imports nothing but the pool.
 */
import { pool } from "../db";
export async function ensureSocialExtrasSchema() {
  await pool.query(`
    -- "About this brand" lives with the brand's social settings; saving auto mode (settings) never touches it.
    ALTER TABLE social_settings ADD COLUMN IF NOT EXISTS brand_voice jsonb;
    CREATE TABLE IF NOT EXISTS social_webhook_endpoints (
      id uuid PRIMARY KEY, user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      url text NOT NULL, events text[] NOT NULL, secret_enc text NOT NULL,
      enabled boolean NOT NULL DEFAULT true, disabled_reason text, failures integer NOT NULL DEFAULT 0,
      last_success_at timestamptz, last_failure_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS social_webhook_endpoints_owner ON social_webhook_endpoints(user_id,created_at);
    CREATE TABLE IF NOT EXISTS social_webhook_deliveries (
      id uuid PRIMARY KEY, endpoint_id uuid NOT NULL REFERENCES social_webhook_endpoints(id) ON DELETE CASCADE,
      user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event text NOT NULL, payload jsonb NOT NULL, state text NOT NULL DEFAULT 'pending', attempt integer NOT NULL DEFAULT 0,
      next_at timestamptz NOT NULL DEFAULT now(), status_code integer, duration_ms integer, error text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS social_webhook_deliveries_due ON social_webhook_deliveries(next_at) WHERE state='pending';
    CREATE INDEX IF NOT EXISTS social_webhook_deliveries_owner ON social_webhook_deliveries(user_id,created_at DESC);
  `);
}
