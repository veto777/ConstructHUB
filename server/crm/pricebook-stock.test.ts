import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";

const url = process.env.DATABASE_URL;
const base = process.env.CRM_TEST_BASE_URL!;
const api = async (path: string, method = "GET", body?: unknown) => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
};

describe("company price book templates", () => {
  it("backfills existing rows once and defaults subsequent rows to custom", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE crm_pb_items (id text)");
      await client.query("INSERT INTO crm_pb_items VALUES ('existing')");
      const source = readFileSync("server/crm/schema-ensure.ts", "utf8");
      const migration = source.match(/DO \$\$ BEGIN\s+LOCK TABLE crm_pb_items[\s\S]*?END \$\$;/)![0];
      await client.query(migration);
      await client.query("INSERT INTO crm_pb_items(id) VALUES ('new')");
      await client.query(migration);
      expect((await client.query("SELECT * FROM crm_pb_items ORDER BY id")).rows).toEqual([
        { id: "existing", is_stock: true }, { id: "new", is_stock: false },
      ]);
    } finally { await client.query("ROLLBACK"); client.release(); await pool.end(); }
  });

  it("locks stock edits and copies edited fields, parts and accessories into an independent custom item", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const ids: string[] = [];
    const prefix = `Stock test ${randomUUID()}`;
    try {
      const source = await api("/api/crm/pricebook/items", "POST", {
        name: prefix, pricingMode: "flat", flatPriceCents: 1000, isStock: true,
        parts: [{ quantityMilli: 2500, notes: "Keep this part" }],
      });
      expect(source.status).toBe(201);
      expect(source.body.isStock).toBe(false);
      ids.push(source.body.id);
      const accessory = await api("/api/crm/pricebook/items", "POST", { name: `${prefix} accessory` });
      ids.push(accessory.body.id);
      const link = await api(`/api/crm/pricebook/items/${source.body.id}/accessories`, "POST", { accessoryItemId: accessory.body.id });
      expect(link.status).toBe(201);
      await pool.query("UPDATE crm_pb_items SET is_stock=true WHERE id=$1", [source.body.id]);
      const path = `/api/crm/pricebook/items/${source.body.id}`;
      for (const [method, suffix, body] of [
        ["PATCH", "", { flatPriceCents: 9999 }], ["PATCH", "", { name: "rename", parts: [] }],
        ["PATCH", "", { qtyFormula: "[QTY] * 2" }], ["DELETE", "", undefined],
        ["POST", "/accessories", { accessoryItemId: accessory.body.id }],
        ["DELETE", `/accessories/${link.body.id}`, undefined],
      ] as const) {
        const refused = await api(path + suffix, method, body);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe("stock_template");
      }
      expect((await api(path + "/save-as", "POST", {})).status).toBe(400);
      expect((await api(path + "/save-as", "POST", { name: prefix.toUpperCase() })).status).toBe(409);
      expect((await api(path + "/save-as", "POST", { name: accessory.body.name })).status).toBe(409);
      const saved = await api(path + "/save-as", "POST", { name: `${prefix} mine`, flatPriceCents: 2200, isStock: true, orgId: "wrong" });
      expect(saved.status).toBe(201);
      ids.push(saved.body.id);
      expect(saved.body).toMatchObject({ isStock: false, flatPriceCents: 2200, orgId: source.body.orgId });
      expect(saved.body.id).not.toBe(source.body.id);
      const company = await api("/api/crm/pricebook/items?stock=true");
      const personal = await api("/api/crm/pricebook/items?stock=false");
      expect(company.body.every((item: any) => item.isStock)).toBe(true);
      expect(personal.body.every((item: any) => !item.isStock)).toBe(true);
      expect(personal.body.some((item: any) => item.id === saved.body.id)).toBe(true);
      const counts = await api("/api/crm/pricebook/items?counts=true");
      expect(counts.body.company).toBeGreaterThan(0);
      expect(counts.body.my).toBeGreaterThan(0);
      const copy = (await api(`/api/crm/pricebook/items/${saved.body.id}`)).body;
      expect(copy.parts).toHaveLength(1);
      expect(copy.parts[0]).toMatchObject({ quantityMilli: 2500, notes: "Keep this part", itemId: saved.body.id });
      expect(copy.accessories).toHaveLength(1);
      expect(copy.accessories[0]).toMatchObject({ accessoryItemId: accessory.body.id, itemId: saved.body.id });
      expect((await api(path)).body.item).toMatchObject({ name: prefix, flatPriceCents: 1000, isStock: true });
      expect((await api(`/api/crm/pricebook/items/${saved.body.id}`, "PATCH", { flatPriceCents: 3300 })).status).toBe(200);
      const editedParts = await api(path + "/save-as", "POST", { name: `${prefix} other`, parts: [{ quantityMilli: 7000 }] });
      expect(editedParts.status).toBe(201);
      ids.push(editedParts.body.id);
      expect((await api(`/api/crm/pricebook/items/${editedParts.body.id}`)).body.parts[0].quantityMilli).toBe(7000);
    } finally {
      await pool.query("DELETE FROM crm_pb_item_accessories WHERE item_id=ANY($1)", [ids]);
      await pool.query("DELETE FROM crm_pb_item_parts WHERE item_id=ANY($1)", [ids]);
      await pool.query("DELETE FROM crm_pb_items WHERE id=ANY($1)", [ids]);
      await pool.end();
    }
  });
});
