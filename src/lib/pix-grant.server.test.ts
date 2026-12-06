/**
 * Caixa Extra v1 — testes da cortesia, do passe pago e do resgate (PR 3).
 *
 * Cobre: cortesia só no clique (180 s, replay idempotente + retomada
 * de outro passe, 3 não pagas/1h por MAC, circuit breaker por filial,
 * backoff 5 → 2 min), passe pago
 * (grant pix_paid, MAC divergente → resgate), resgate (transferência +
 * revogação do MAC antigo, escopo por filial, rate-limit por MAC e por
 * filial com bloqueio de 15 min).
 *
 * O `admin` é falso (em memória, com `then` para o `await` direto do
 * builder) e o `issuePixAccessGrant` real é exercitado (device falso com
 * assignment válido). Nenhum teste toca na rede nem no banco real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  decideGraceSessionSeconds,
  grantPixGrace,
  grantPixPaid,
  redeemPixPass,
  PIX_GRACE_MAX_UNPAID_PER_MAC_1H,
} from "./pix-grant.server";

const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const BRANCH_ID = "00000000-0000-4000-8000-000000000002";
const OTHER_BRANCH_ID = "00000000-0000-4000-8000-000000000003";
const DEVICE_ID = "00000000-0000-4000-8000-000000000004";
const MAC = "AA:BB:CC:DD:EE:FF";
const NEW_MAC = "11:22:33:44:55:66";
const LOGIN_ONLY = "http://192.168.88.1/login";

const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  process.env["HOTSPOT_CREDENTIAL_SECRET"] = "x".repeat(32);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env["HOTSPOT_CREDENTIAL_SECRET"];
});

// ---------------------------------------------------------------------------
// Admin falso (thenable): from()/rpc() com a superfície usada pelos grants.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private patch: Row | null = null;
  private inserted: Row | null = null;
  private upserted: { row: Row; onConflict: string } | null = null;
  private sortCol: string | null = null;
  private sortAsc = true;
  private limitN: number | null = null;

  order(col: string, options?: { ascending?: boolean }): this {
    this.sortCol = col;
    this.sortAsc = options?.ascending ?? true;
    return this;
  }

  limit(n: number): this {
    this.limitN = n;
    return this;
  }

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

  gte(col: string, value: unknown): this {
    this.filters.push(
      (row) => row[col] != null && String(row[col]) >= String(value),
    );
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push((row) => values.includes(row[col]));
    return this;
  }

  update(patch: Row): this {
    this.patch = patch;
    return this;
  }

  insert(row: Row): this {
    this.inserted = { ...row, id: row["id"] ?? `fake-${Math.random().toString(36).slice(2)}` };
    return this;
  }

  upsert(row: Row, options?: { onConflict?: string }): this {
    this.upserted = { row, onConflict: options?.onConflict ?? "id" };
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

  private execute(): { data: unknown; error: unknown } {
    if (this.inserted) {
      (this.store[this.table] ??= []).push(this.inserted);
      return { data: this.inserted, error: null };
    }
    if (this.upserted) {
      const rows = (this.store[this.table] ??= []);
      // onConflict pode ser composto ("branch_id,ip_address") — casa
      // todas as colunas (Fase 3, item 15 — M3).
      const keys = this.upserted.onConflict.split(",").map((key) => key.trim());
      const index = rows.findIndex((row) =>
        keys.every((key) => row[key] === this.upserted!.row[key]),
      );
      if (index >= 0) rows[index] = { ...rows[index], ...this.upserted.row };
      else rows.push({ ...this.upserted.row });
      return { data: this.upserted.row, error: null };
    }
    if (this.patch) {
      for (const row of this.rows()) Object.assign(row, this.patch);
      return { data: this.rows(), error: null };
    }
    return { data: this.rows(), error: null };
  }

  async maybeSingle() {
    const result = this.execute();
    const rows = Array.isArray(result.data) ? result.data : result.data ? [result.data] : [];
    return { data: rows[0] ?? null, error: null };
  }

  async single() {
    const result = await this.maybeSingle();
    if (!result.data) return { data: null, error: { message: "not found" } };
    return result;
  }

  then(resolve: (value: { data: unknown; error: unknown }) => unknown, reject?: (reason: unknown) => unknown) {
    return Promise.resolve(this.execute()).then(resolve, reject);
  }
}

function makeFakeAdmin(input: {
  passes?: Row[];
  configs?: Row[];
  grants?: Row[];
  handoffs?: Row[];
  blocks?: Row[];
  branches?: Row[];
  devices?: Row[];
}) {
  const store: Record<string, Row[]> = {
    wifi_paid_passes: [...(input.passes ?? [])],
    branch_pix_configs: [...(input.configs ?? [])],
    hotspot_access_grants: [...(input.grants ?? [])],
    hotspot_portal_handoffs: [...(input.handoffs ?? [])],
    wifi_pix_redeem_blocks: [...(input.blocks ?? [])],
    branches: [...(input.branches ?? [])],
    hotspot_devices: input.devices ?? [
      {
        id: DEVICE_ID,
        company_id: COMPANY_ID,
        branch_id: BRANCH_ID,
        hotspot_config_id: "cfg-1",
        assignment_version: 3,
        assignment_applied_version: 3,
        status: "operational",
      },
    ],
  };
  const buckets = new Map<string, { start: number; count: number }>();
  const admin = {
    _store: store,
    _buckets: buckets,
    from(table: string) {
      return new FakeQuery(table, store);
    },
    async rpc(name: string, args: Record<string, unknown>) {
      if (name !== "consume_portal_checkin_rate_limit") {
        return { data: null, error: { message: `rpc desconhecida: ${name}` } };
      }
      const key = String(args["p_bucket_key"]);
      const limit = Number(args["p_limit"]);
      const windowSeconds = Number(args["p_window_seconds"]);
      const nowMs = Date.now();
      const bucket = buckets.get(key);
      if (!bucket || nowMs >= bucket.start + windowSeconds * 1000) {
        buckets.set(key, { start: nowMs, count: 1 });
        return { data: true, error: null };
      }
      if (bucket.count >= limit) return { data: false, error: null };
      bucket.count += 1;
      return { data: true, error: null };
    },
  };
  return admin as any;
}

function passRow(overrides: Row = {}): Row {
  return {
    id: "pass-1",
    company_id: COMPANY_ID,
    branch_id: BRANCH_ID,
    plan_id: "plan-1",
    plan_name: "1 hora",
    duration_minutes: 60,
    download_kbps: 20_000,
    upload_kbps: 10_000,
    amount_cents: 500,
    psp_provider: "asaas",
    psp_payment_id: "pay_123",
    txid: "MT00ABCDEF1234567890ABCDEF12",
    last_psp_sync_at: null,
    pix_payload: "00020126...",
    pix_qr_image: null,
    status: "pending",
    mac_address: MAC,
    ip_address: "192.168.88.10",
    device_type: "ios",
    rescue_code: null,
    rescue_code_used_at: null,
    grace_granted_at: null,
    grace_count: 0,
    paid_at: null,
    expires_at: null,
    qr_expires_at: isoIn(10 * 60 * 1000),
    refunded_at: null,
    created_at: isoAgo(60 * 1000),
    ...overrides,
  };
}

function graceConfigRow(overrides: Row = {}): Row {
  return {
    branch_id: BRANCH_ID,
    grace_backoff_threshold: 5,
    grace_circuit_breaker_per_hour: 25,
    ...overrides,
  };
}

function handoffRow(overrides: Row = {}): Row {
  return {
    id: "handoff-1",
    slug: "filial-teste",
    device_id: DEVICE_ID,
    assignment_version: 3,
    mac_address: MAC,
    ip_address: "192.168.88.10",
    login_only_url: LOGIN_ONLY,
    expires_at: isoIn(10 * 60 * 1000),
    ...overrides,
  };
}

function pixGrantRow(overrides: Row = {}): Row {
  return {
    id: `grant-${Math.random().toString(36).slice(2)}`,
    username: `mt_${"a".repeat(32)}`,
    mac_address: MAC,
    grant_kind: "pix_grace",
    pending_checkin: { kind: "pix_grace", pass_id: "pass-1", session_seconds: 180 },
    expires_at: isoIn(10 * 60 * 1000),
    revoked_at: null,
    ...overrides,
  };
}

describe("decideGraceSessionSeconds (backoff, trava 5)", () => {
  it("3 min normal; 2 min acima do limiar", () => {
    expect(decideGraceSessionSeconds(5, 5)).toBe(180);
    expect(decideGraceSessionSeconds(6, 5)).toBe(120);
    expect(decideGraceSessionSeconds(0, 5)).toBe(180);
  });
});

describe("grantPixGrace", () => {
  it("concede a cortesia no clique: grant pix_grace + credenciais + 180 s", async () => {
    const admin = makeFakeAdmin({
      passes: [passRow()],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.sessionSeconds).toBe(180);
    expect(outcome.alreadyGranted).toBe(false);
    expect(outcome.login.loginUrl).toBe(LOGIN_ONLY);
    expect(outcome.login.username.startsWith("mt_")).toBe(true);
    expect(outcome.login.password.length).toBeGreaterThan(10);
    const grants = admin._store.hotspot_access_grants;
    expect(grants).toHaveLength(1);
    expect(grants[0].grant_kind).toBe("pix_grace");
    expect((grants[0].pending_checkin as Row)["pass_id"]).toBe("pass-1");
    const pass = admin._store.wifi_paid_passes[0];
    expect(pass.grace_count).toBe(1);
    expect(pass.grace_granted_at).not.toBeNull();
  });

  it("replay idempotente: segunda chamada devolve o grant ativo sem contar de novo", async () => {
    const admin = makeFakeAdmin({
      passes: [passRow({ grace_granted_at: isoAgo(60 * 1000), grace_count: 1 })],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
      grants: [pixGrantRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.alreadyGranted).toBe(true);
    expect(outcome.sessionSeconds).toBe(180);
    expect(admin._store.hotspot_access_grants).toHaveLength(1);
    expect(admin._store.wifi_paid_passes[0].grace_count).toBe(1);
  });

  it("backoff: mais de 5 não pagas na filial em 10 min → 120 s", async () => {
    const recentUnpaid = Array.from({ length: 6 }, (_, i) =>
      passRow({
        id: `pass-old-${i}`,
        txid: `MT00ABCDEF1234567890ABCDE${i}0`,
        mac_address: `AA:BB:CC:DD:EE:${String(10 + i).padStart(2, "0")}`,
        grace_granted_at: isoAgo(5 * 60 * 1000),
        status: "pending",
      }),
    );
    const admin = makeFakeAdmin({
      passes: [passRow(), ...recentUnpaid],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.sessionSeconds).toBe(120);
  });

  it(`limite por MAC: ${PIX_GRACE_MAX_UNPAID_PER_MAC_1H} não pagas em 1h → negada`, async () => {
    const oldGraces = [0, 1, 2].map((i) =>
      passRow({
        id: `pass-old-${i}`,
        txid: `MT00ABCDEF1234567890ABCDE${i}0`,
        grace_granted_at: isoAgo(30 * 60 * 1000),
        status: "expired",
      }),
    );
    const admin = makeFakeAdmin({
      passes: [passRow(), ...oldGraces],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome !== "denied") return;
    expect(outcome.reason).toBe("grace_mac_limit");
    expect(admin._store.hotspot_access_grants).toHaveLength(0);
  });

  it("janela do limite por MAC: 2 não pagas há 2h não contam → concedida", async () => {
    const oldGraces = [0, 1].map((i) =>
      passRow({
        id: `pass-old-${i}`,
        txid: `MT00ABCDEF1234567890ABCDE${i}0`,
        grace_granted_at: isoAgo(2 * 60 * 60 * 1000),
        status: "expired",
      }),
    );
    const admin = makeFakeAdmin({
      passes: [passRow(), ...oldGraces],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
  });

  it("retomada na recompra: cortesia ativa de outro passe → concedida sem gastar nova", async () => {
    const admin = makeFakeAdmin({
      passes: [passRow()],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
      grants: [
        {
          id: "grant-other-pass",
          username: "mt_AAAAAAAAAAAAAAAA",
          mac_address: MAC,
          grant_kind: "pix_grace",
          pending_checkin: { kind: "pix_grace", pass_id: "pass-other", session_seconds: 180 },
          expires_at: isoIn(5 * 60 * 1000),
          revoked_at: null,
        },
      ],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.alreadyGranted).toBe(true);
    expect(outcome.login.username).toBe("mt_AAAAAAAAAAAAAAAA");
    expect(admin._store.hotspot_access_grants).toHaveLength(1);
  });

  it("circuit breaker: 25 cortesias na filial em 1h → negada", async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      passRow({
        id: `pass-b-${i}`,
        txid: `MT00ABCDEF1234567890ABC${String(i).padStart(2, "0")}0`,
        mac_address: `AA:BB:CC:DD:${String(Math.floor(i / 100)).padStart(2, "0")}:${String(i % 100).padStart(2, "0")}`,
        grace_granted_at: isoAgo(30 * 60 * 1000),
        status: "pending",
      }),
    );
    const admin = makeFakeAdmin({
      passes: [passRow(), ...many],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome !== "denied") return;
    expect(outcome.reason).toBe("grace_branch_limit");
  });

  it("passe já pago, QR expirado ou sem handoff → negada sem criar grant", async () => {
    const paidAdmin = makeFakeAdmin({
      passes: [passRow({ status: "paid", paid_at: isoAgo(1000), expires_at: isoIn(3600 * 1000) })],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
    });
    expect(
      (await grantPixGrace(paidAdmin, { txid: "MT00ABCDEF1234567890ABCDEF12", macAddress: MAC, handoffId: "handoff-1" })).outcome,
    ).toBe("denied");

    const noHandoffAdmin = makeFakeAdmin({
      passes: [passRow()],
      configs: [graceConfigRow()],
      handoffs: [],
    });
    const noHandoff = await grantPixGrace(noHandoffAdmin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(noHandoff.outcome).toBe("denied");
    if (noHandoff.outcome === "denied") expect(noHandoff.reason).toBe("no_handoff");
  });
});

describe("grantPixPaid", () => {
  it("passe pago → grant pix_paid com tempo restante", async () => {
    const admin = makeFakeAdmin({
      passes: [
        passRow({
          status: "paid",
          paid_at: isoAgo(1000),
          expires_at: isoIn(3600 * 1000),
          rescue_code: "K7M9P2X4",
        }),
      ],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixPaid(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.login.username.startsWith("mt_")).toBe(true);
    expect(outcome.passSecondsLeft).toBeGreaterThan(3500);
    expect(outcome.passSecondsLeft).toBeLessThanOrEqual(3600);
    expect(admin._store.hotspot_access_grants[0].grant_kind).toBe("pix_paid");
  });

  it("passe pendente → negada", async () => {
    const pendingAdmin = makeFakeAdmin({
      passes: [passRow()],
      handoffs: [handoffRow()],
    });
    const pending = await grantPixPaid(pendingAdmin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(pending.outcome).toBe("denied");
  });

  it("Fase 1 (A3): MAC do corpo divergente do handoff não nega — o grant sai para o MAC do handoff", async () => {
    const admin = makeFakeAdmin({
      passes: [
        passRow({ status: "paid", paid_at: isoAgo(1000), expires_at: isoIn(3600 * 1000) }),
      ],
      handoffs: [handoffRow()],
    });
    const outcome = await grantPixPaid(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    // O grant é do aparelho do handoff (MAC), não do corpo (NEW_MAC).
    expect(admin._store.hotspot_access_grants[0].mac_address).toBe(MAC);
  });

  it("Fase 1 (A3): corpo com o MAC da vítima + handoff com o MAC do atacante → negada", async () => {
    const admin = makeFakeAdmin({
      passes: [
        passRow({ status: "paid", paid_at: isoAgo(1000), expires_at: isoIn(3600 * 1000) }),
      ],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    const outcome = await grantPixPaid(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.reason).toBe("mac_mismatch");
    expect(admin._store.hotspot_access_grants).toHaveLength(0);
  });
});

describe("grantPixGrace — Fase 1 (A3)", () => {
  it("corpo com o MAC da vítima + handoff com o MAC do atacante → cortesia negada", async () => {
    const admin = makeFakeAdmin({
      passes: [passRow()],
      configs: [graceConfigRow()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.reason).toBe("mac_mismatch");
    expect(admin._store.hotspot_access_grants).toHaveLength(0);
  });
});

describe("RB sem filial vinculada (empresa com matriz sem filial)", () => {
  const branchlessDevice = {
    id: DEVICE_ID,
    company_id: COMPANY_ID,
    branch_id: null,
    hotspot_config_id: "cfg-1",
    assignment_version: 3,
    assignment_applied_version: 3,
    status: "operational",
  };
  const hqBranch = {
    id: BRANCH_ID,
    company_id: COMPANY_ID,
    is_headquarters: true,
    created_at: isoAgo(24 * 3600 * 1000),
  };
  const branchlessAdmin = (extra: Parameters<typeof makeFakeAdmin>[0] = {}) =>
    makeFakeAdmin({
      branches: [hqBranch],
      devices: [branchlessDevice],
      configs: [graceConfigRow()],
      handoffs: [handoffRow()],
      ...extra,
    });

  it("cortesia concedida quando o passe é da filial sede", async () => {
    const admin = branchlessAdmin({ passes: [passRow()] });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(outcome.sessionSeconds).toBe(180);
    expect(admin._store.hotspot_access_grants).toHaveLength(1);
    expect(admin._store.hotspot_access_grants[0].grant_kind).toBe("pix_grace");
    // A trigger guard_hotspot_grant_assignment exige alvo "company" quando
    // a RB não tem filial: o grant é gravado da empresa, não da sede.
    expect(admin._store.hotspot_access_grants[0].portal_target_kind).toBe("company");
    expect(admin._store.hotspot_access_grants[0].portal_target_id).toBe(COMPANY_ID);
  });

  it("cortesia negada quando o passe é de filial que não é a sede", async () => {
    const admin = branchlessAdmin({
      passes: [passRow({ branch_id: OTHER_BRANCH_ID })],
    });
    const outcome = await grantPixGrace(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.reason).toBe("grant_failed");
    expect(admin._store.hotspot_access_grants).toHaveLength(0);
  });

  it("passe pago concedido para RB sem filial (sede)", async () => {
    const admin = branchlessAdmin({
      passes: [
        passRow({
          status: "paid",
          paid_at: isoAgo(1000),
          expires_at: isoIn(3600 * 1000),
          rescue_code: "K7M9P2X4",
        }),
      ],
    });
    const outcome = await grantPixPaid(admin, {
      txid: "MT00ABCDEF1234567890ABCDEF12",
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("granted");
    if (outcome.outcome !== "granted") return;
    expect(admin._store.hotspot_access_grants[0].grant_kind).toBe("pix_paid");
    expect(admin._store.hotspot_access_grants[0].portal_target_kind).toBe("company");
    expect(admin._store.hotspot_access_grants[0].portal_target_id).toBe(COMPANY_ID);
  });

  it("resgate funciona para RB sem filial (sede)", async () => {
    const admin = branchlessAdmin({
      passes: [
        passRow({
          status: "paid",
          paid_at: isoAgo(1000),
          expires_at: isoIn(3600 * 1000),
          rescue_code: "K7M9P2X4",
        }),
      ],
    });
    const outcome = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("redeemed");
  });
});

describe("redeemPixPass (trava 3)", () => {
  function paidPassWithCode(overrides: Row = {}): Row {
    return passRow({
      status: "paid",
      paid_at: isoAgo(1000),
      expires_at: isoIn(3600 * 1000),
      rescue_code: "K7M9P2X4",
      ...overrides,
    });
  }

  it("código válido transfere o passe, revoga o grant antigo e devolve credenciais", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
      grants: [pixGrantRow({ grant_kind: "pix_paid", pending_checkin: { kind: "pix_paid", pass_id: "pass-1" } })],
    });
    const outcome = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9-P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("redeemed");
    if (outcome.outcome !== "redeemed") return;
    expect(outcome.login).not.toBeNull();
    expect(outcome.login?.username.startsWith("mt_")).toBe(true);
    expect(outcome.planName).toBe("1 hora");
    const pass = admin._store.wifi_paid_passes[0];
    expect(pass.mac_address).toBe(NEW_MAC);
    expect(pass.rescue_code_used_at).not.toBeNull();
    const oldGrant = admin._store.hotspot_access_grants.find(
      (grant: Row) => grant["grant_kind"] === "pix_paid" && (grant["pending_checkin"] as Row)?.["pass_id"] === "pass-1" && grant["username"] === `mt_${"a".repeat(32)}`,
    );
    expect(oldGrant?.revoked_at).not.toBeNull();
  });

  it("código inválido, inexistente ou de outra filial → negada sem transferir", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    const invalid = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9-P2X0",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(invalid.outcome).toBe("denied");
    if (invalid.outcome === "denied") expect(invalid.reason).toBe("invalid_code");

    const wrongBranch = await redeemPixPass(admin, {
      branchId: OTHER_BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(wrongBranch.outcome).toBe("denied");
    if (wrongBranch.outcome === "denied") expect(wrongBranch.reason).toBe("not_found");
    expect(admin._store.wifi_paid_passes[0].mac_address).toBe(MAC);
  });

  it("Fase 1 (A2): código já usado não resgata de novo", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode({ rescue_code_used_at: isoAgo(60 * 1000) })],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    const outcome = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.reason).toBe("code_already_used");
    expect(admin._store.wifi_paid_passes[0].mac_address).toBe(MAC);
  });

  it("passe expirado não resgata", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode({ expires_at: isoAgo(1000) })],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    const outcome = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") expect(outcome.reason).toBe("not_found");
  });

  it("sem handoff, a transferência vale e o login fica null (reconecta depois)", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [],
    });
    const outcome = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
    });
    expect(outcome.outcome).toBe("redeemed");
    if (outcome.outcome !== "redeemed") return;
    expect(outcome.login).toBeNull();
    expect(admin._store.wifi_paid_passes[0].mac_address).toBe(NEW_MAC);
  });

  it("30 falhas de um IP em 10 min → bloqueio de 15 min daquele IP", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    let lastOutcome: Awaited<ReturnType<typeof redeemPixPass>> | null = null;
    for (let i = 0; i < 31; i += 1) {
      lastOutcome = await redeemPixPass(admin, {
        branchId: BRANCH_ID,
        code: "AAAA2222",
        macAddress: `AA:BB:CC:DD:EE:${String(i).padStart(2, "0")}`,
        handoffId: "handoff-1",
      });
    }
    expect(lastOutcome?.outcome).toBe("denied");
    if (lastOutcome?.outcome === "denied") {
      expect(lastOutcome.reason).toBe("branch_blocked");
    }
    expect(admin._store.wifi_pix_redeem_blocks).toHaveLength(1);
    // Com o bloqueio ativo, até o código certo é negado.
    const blocked = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
    });
    expect(blocked.outcome).toBe("denied");
    if (blocked.outcome === "denied") expect(blocked.reason).toBe("branch_blocked");
  });

  it("Fase 3 (M3): o bloqueio é por IP — outro IP resgata normal na mesma filial", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    // 31 falhas do IP-A (MACs girando para não cair no limite por MAC).
    for (let i = 0; i < 31; i += 1) {
      await redeemPixPass(admin, {
        branchId: BRANCH_ID,
        code: "AAAA2222",
        macAddress: `AA:BB:CC:DD:EE:${String(i).padStart(2, "0")}`,
        handoffId: "handoff-1",
        clientIp: "203.0.113.1",
      });
    }
    const blocks = admin._store.wifi_pix_redeem_blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0].ip_address).toBe("203.0.113.1");
    // O IP-A segue bloqueado até com o código certo…
    const blocked = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
      clientIp: "203.0.113.1",
    });
    expect(blocked.outcome).toBe("denied");
    if (blocked.outcome === "denied") expect(blocked.reason).toBe("branch_blocked");
    // …mas outro IP na mesma filial resgata normal.
    const otherIp = await redeemPixPass(admin, {
      branchId: BRANCH_ID,
      code: "K7M9P2X4",
      macAddress: NEW_MAC,
      handoffId: "handoff-1",
      clientIp: "198.51.100.2",
    });
    expect(otherIp.outcome).toBe("redeemed");
  });

  it("6ª tentativa no mesmo MAC em 10 min → negada por rate-limit", async () => {
    const admin = makeFakeAdmin({
      passes: [paidPassWithCode()],
      handoffs: [handoffRow({ mac_address: NEW_MAC })],
    });
    let lastOutcome: Awaited<ReturnType<typeof redeemPixPass>> | null = null;
    for (let i = 0; i < 6; i += 1) {
      lastOutcome = await redeemPixPass(admin, {
        branchId: BRANCH_ID,
        code: "ZZZZ9999".replace("9", "8"),
        macAddress: NEW_MAC,
        handoffId: "handoff-1",
      });
    }
    expect(lastOutcome?.outcome).toBe("denied");
    if (lastOutcome?.outcome === "denied") {
      expect(lastOutcome.reason).toBe("too_many_attempts");
    }
  });
});
