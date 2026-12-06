/**
 * Caixa Extra v1 — autorização RADIUS de grants pagos (PR 3, §6.2).
 *
 * Cobre o caso da RB sem filial vinculada: o grant pago é gravado com alvo
 * "company" (exigência da trigger guard_hotspot_grant_assignment e do
 * validate_hotspot_assignment) e o authorizePixGrant resolve a filial sede
 * para o modo e a política. Um grant de filial que não é a sede continua
 * negado.
 *
 * O `admin` é falso (em memória). Nenhum teste toca na rede nem no banco real.
 */

import { beforeEach, describe, expect, it } from "vitest";

import { authorizeHotspotAccess } from "./hotspot-access.server";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const BRANCH_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_BRANCH_ID = "00000000-0000-4000-8000-000000000003";
const DEVICE_ID = "00000000-0000-4000-8000-000000000004";
const MAC = "AA:BB:CC:DD:EE:FF";
const ROUTER_IDENTITY = "MT-RB000001";
const LOGIN_ONLY = "http://192.168.88.1/login";

const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeEach(() => {
  process.env["HOTSPOT_CREDENTIAL_SECRET"] = "x".repeat(32);
});

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private sortCol: string | null = null;
  private sortAsc = true;
  private limitN: number | null = null;

  constructor(
    private readonly table: string,
    private readonly store: Record<string, Row[]>,
  ) {}

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  is(col: string, value: unknown): this {
    this.filters.push((row) => (value === null ? row[col] == null : row[col] === value));
    return this;
  }

  gt(col: string, value: unknown): this {
    this.filters.push(
      (row) => row[col] != null && String(row[col]) > String(value),
    );
    return this;
  }

  order(col: string, options?: { ascending?: boolean }): this {
    this.sortCol = col;
    this.sortAsc = options?.ascending ?? true;
    return this;
  }

  limit(n: number): this {
    this.limitN = n;
    return this;
  }

  private rows(): Row[] {
    let rows = (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((filter) => filter(row)),
    );
    if (this.sortCol) {
      const col = this.sortCol;
      const asc = this.sortAsc;
      rows = [...rows].sort((a, b) =>
        String(a[col] ?? "") < String(b[col] ?? "")
          ? asc
            ? -1
            : 1
          : String(a[col] ?? "") > String(b[col] ?? "")
            ? asc
              ? 1
              : -1
            : 0,
      );
    }
    if (this.limitN != null) rows = rows.slice(0, this.limitN);
    return rows;
  }

  async maybeSingle() {
    const rows = this.rows();
    return { data: rows[0] ?? null, error: null };
  }

  then(resolve: (value: { data: unknown; error: unknown }) => unknown) {
    return Promise.resolve({ data: this.rows(), error: null }).then(resolve);
  }
}

function makeFakeAdmin(overrides: {
  grant?: Row;
  deviceBranchId?: string | null;
  pixConfig?: Row | null;
} = {}) {
  const grant: Row = {
    id: "grant-1",
    device_id: DEVICE_ID,
    assignment_version: 3,
    username: `mt_${"a".repeat(32)}`,
    mac_address: MAC,
    company_id: COMPANY_ID,
    portal_target_id: COMPANY_ID,
    portal_target_kind: "company",
    grant_kind: "pix_grace",
    pending_checkin: { kind: "pix_grace", pass_id: "pass-1", session_seconds: 180 },
    expires_at: isoIn(10 * 60 * 1000),
    revoked_at: null,
    last_authenticated_at: null,
    ...(overrides.grant ?? {}),
  };
  const store: Record<string, Row[]> = {
    hotspot_access_grants: [grant],
    hotspot_devices: [
      {
        id: DEVICE_ID,
        router_identity: ROUTER_IDENTITY,
        company_id: COMPANY_ID,
        branch_id: overrides.deviceBranchId ?? null,
        hotspot_config_id: "cfg-1",
        assignment_version: 3,
        assignment_applied_version: 3,
        status: "operational",
      },
    ],
    branches: [
      {
        id: BRANCH_ID,
        company_id: COMPANY_ID,
        is_headquarters: true,
        created_at: "2026-01-01T00:00:00.000Z",
      },
    ],
    branch_pix_configs: [
      overrides.pixConfig ?? {
        id: "cfg-pix-1",
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
        status: "active",
        psp_provider: "lynxpix",
        access_token_encrypted: "enc",
        manual_override: true,
        auto_schedule: null,
        timezone: "America/Sao_Paulo",
      },
    ],
    wifi_paid_passes: [
      {
        id: "pass-1",
        status: "pending",
        download_kbps: 10_000,
        upload_kbps: 5_000,
        expires_at: null,
      },
    ],
    hotspot_configs: [],
  };
  return {
    from(table: string) {
      return new FakeQuery(table, store);
    },
  } as any;
}

describe("authorizeHotspotAccess — grant pago de RB sem filial", () => {
  it("cortesia com alvo 'company' autoriza 180 s a 2M (modo pago da sede)", async () => {
    const admin = makeFakeAdmin();
    const reply = await authorizeHotspotAccess(admin, {
      username: `mt_${"a".repeat(32)}`,
      mac: MAC,
      routerIdentity: ROUTER_IDENTITY,
    });
    expect(reply).not.toBeNull();
    expect(reply?.sessionTimeoutSeconds).toBe(180);
    expect(reply?.idleTimeoutSeconds).toBe(180);
    expect(reply?.downloadKbps).toBe(2048);
    expect(reply?.uploadKbps).toBe(2048);
  });

  it("grant de filial que não é a sede é negado", async () => {
    const admin = makeFakeAdmin({
      grant: {
        portal_target_id: OTHER_BRANCH_ID,
        portal_target_kind: "branch",
      },
    });
    const reply = await authorizeHotspotAccess(admin, {
      username: `mt_${"a".repeat(32)}`,
      mac: MAC,
      routerIdentity: ROUTER_IDENTITY,
    });
    expect(reply).toBeNull();
  });

  it("sem modo pago na sede, a cortesia é negada", async () => {
    const admin = makeFakeAdmin({
      pixConfig: {
        id: "cfg-pix-1",
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
        status: "active",
        psp_provider: "lynxpix",
        access_token_encrypted: "enc",
        manual_override: false,
        auto_schedule: null,
        timezone: "America/Sao_Paulo",
      },
    });
    const reply = await authorizeHotspotAccess(admin, {
      username: `mt_${"a".repeat(32)}`,
      mac: MAC,
      routerIdentity: ROUTER_IDENTITY,
    });
    expect(reply).toBeNull();
  });
});
