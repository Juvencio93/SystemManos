/**
 * Caixa Extra — testes do emissor de DM (PR 2).
 *
 * Cobre o `requestPixDmAfterSettle` (gate + outbox), o gatilho dentro
 * do `verifyAndSettlePixPass` (só dispara quando ESTA chamada deu a
 * baixa) e o fallback do heartbeat (`buildHotspotCommand`). O `admin`
 * é falso, em memória — nenhum teste toca na rede nem no banco real.
 *
 * Casos: baixa com cortesia ativa → pedido pending com os dados da
 * sessão atual; sem cortesia / cortesia revogada / expirada → sem
 * pedido (a sessão paga já nasceu pelo portal, ou nunca houve
 * cortesia); mesmo pagamento duas vezes → um pedido só; tabela sem
 * migração → dm_unavailable sem derrubar a baixa; pedido pendente há
 * mais de 2 min → fallback remove a sessão pelo usuário da cortesia,
 * 1× só; pedido fresco → nada.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildHotspotCommand, type HotspotCommandDevice } from "./rb-command.server";
import {
  buildPixDmFallbackScript,
  dispatchPixDmAfterSettle,
  loadStalePixDmRequestForFallback,
  markPixDmRequestFallbackSent,
  PIX_DM_FALLBACK_AFTER_MS,
  PIX_DM_REQUEST_TTL_MS,
  requestPixDmAfterSettle,
} from "./pix-dm.server";
import {
  verifyAndSettlePixPass,
  type BranchPixConfigRow,
  type PixPassRow,
} from "./pix-pass.server";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-10T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const minutesAgo = (n: number) => iso(NOW.getTime() - n * 60_000);
const minutesAhead = (n: number) => iso(NOW.getTime() + n * 60_000);

const BRANCH_ID = "11111111-2222-3333-4444-555555555555";
const TXID = "MT11A1B2C3D4E5F6A1B2C3D4";
const MAC = "AA:BB:CC:DD:EE:FF";
const GRACE_USER = "mt_OrSP2pB8DwpdyJJG0krEl0sX8KurkDA8";

// ---------------------------------------------------------------------------
// Admin falso (supabase em memória): from()/rpc() com a superfície usada
// pelo motor + pelo DM. O settle vira o passe para `paid` na loja; o
// insert na outbox respeita o UNIQUE (pass_id, grant_id).
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];
  private sortCol: string | null = null;
  private sortAsc = true;
  private limitN: number | null = null;
  private pending: { data: unknown; error: unknown } | null = null;
  private pendingPatch: Row | null = null;

  constructor(
    private readonly table: string,
    private readonly store: Record<string, Row[]>,
    private readonly failDmInsert: boolean,
  ) {}

  select(_cols: string): this {
    return this;
  }

  eq(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  is(col: string, value: unknown): this {
    this.filters.push((row) => row[col] === value);
    return this;
  }

  gt(col: string, value: unknown): this {
    this.filters.push((row) => String(row[col] ?? "") > String(value));
    return this;
  }

  lt(col: string, value: unknown): this {
    this.filters.push((row) => String(row[col] ?? "") < String(value));
    return this;
  }

  in(col: string, values: unknown[]): this {
    this.filters.push((row) => values.includes(row[col]));
    return this;
  }

  order(col: string, opts: { ascending: boolean }): this {
    this.sortCol = col;
    this.sortAsc = opts.ascending;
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
      rows = [...rows].sort((a, b) =>
        String(a[col] ?? "").localeCompare(String(b[col] ?? "")),
      );
      if (!this.sortAsc) rows.reverse();
    }
    if (this.limitN !== null) rows = rows.slice(0, this.limitN);
    return rows;
  }

  /**
   * O cliente real só executa na hora do await/terminal — os filtros
   * valem mesmo quando o update() vem antes dos eq() na cadeia. O
   * fake adia o update até a execução, igual ao cliente real.
   */
  private execute(): { data: unknown; error: unknown } {
    if (this.pendingPatch) {
      const matched = this.rows();
      for (const row of matched) Object.assign(row, this.pendingPatch);
      this.pendingPatch = null;
      this.pending = { data: matched, error: null };
    }
    if (this.pending) return this.pending;
    return { data: this.rows(), error: null };
  }

  /** Thenable: `await admin.from(...).eq(...)` sem terminal, como no motor. */
  then<TResult1 = { data: unknown; error: unknown }, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }

  async maybeSingle() {
    const res = this.execute();
    if (Array.isArray(res.data)) return { data: res.data[0] ?? null, error: res.error };
    return res;
  }

  async single() {
    const res = this.execute();
    if (Array.isArray(res.data)) {
      if (res.data.length !== 1) {
        return { data: null, error: { message: "single row expected" } };
      }
      return { data: res.data[0], error: res.error };
    }
    return res;
  }

  insert(input: Row | Row[]): this {
    const rows = Array.isArray(input) ? input : [input];
    if (this.table === "wifi_pix_dm_requests" && this.failDmInsert) {
      this.pending = { data: null, error: { code: "42P01", message: "relation does not exist" } };
      return this;
    }
    for (const row of rows) {
      if (this.table === "wifi_pix_dm_requests") {
        const clash = (this.store[this.table] ?? []).some(
          (r) => r["pass_id"] === row["pass_id"] && r["grant_id"] === row["grant_id"],
        );
        if (clash) {
          this.pending = { data: null, error: { code: "23505", message: "duplicate key" } };
          return this;
        }
      }
      const stored = { id: `dm-${Math.random().toString(36).slice(2, 10)}`, ...row };
      (this.store[this.table] ??= []).push(stored);
      this.pending = { data: stored, error: null };
    }
    return this;
  }

  update(patch: Row): this {
    this.pendingPatch = patch;
    return this;
  }
}

function makeFakeAdmin(input: {
  passes?: PixPassRow[];
  configs?: BranchPixConfigRow[];
  grants?: Row[];
  devices?: Row[];
  dmRequests?: Row[];
  claimWins?: boolean;
  failDmInsert?: boolean;
}) {
  const store: Record<string, Row[]> = {
    wifi_paid_passes: [...(input.passes ?? [])] as unknown as Row[],
    branch_pix_configs: [...(input.configs ?? [])] as unknown as Row[],
    hotspot_access_grants: [...(input.grants ?? [])],
    hotspot_devices: [...(input.devices ?? [])],
    wifi_pix_dm_requests: [...(input.dmRequests ?? [])],
  };
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const claimWins = input.claimWins ?? true;
  const admin = {
    _store: store,
    rpcCalls,
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === "claim_pix_pass_psp_sync") return { data: claimWins, error: null };
      if (name === "settle_pix_pass") {
        const row = store["wifi_paid_passes"]?.find((r) => r["txid"] === args["p_txid"]);
        if (row) {
          if (row["status"] === "paid") return { data: { result: "duplicate" }, error: null };
          row["status"] = "paid";
          row["paid_at"] = args["p_paid_at"];
          row["settled_by"] = args["p_settled_by"];
          row["expires_at"] = "2026-12-10T14:00:00.000Z";
        }
        return {
          data: { result: "applied", expires_at: "2026-12-10T14:00:00.000Z" },
          error: null,
        };
      }
      return { data: null, error: { message: `rpc ${name} sem mock` } };
    },
    from: (table: string) => new FakeQuery(table, store, input.failDmInsert ?? false),
  };
  return admin as any;
}

function mockFetch(handler: (url: string) => { ok: boolean; status: number; body: unknown }) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const result = handler(String(input));
    return { ok: result.ok, status: result.status, json: async () => result.body };
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function pendingPass(overrides: Partial<PixPassRow> = {}): PixPassRow {
  return {
    id: "pass-1",
    company_id: "company-1",
    branch_id: BRANCH_ID,
    plan_id: "plan-1",
    plan_name: "Help-Me!",
    duration_minutes: 30,
    download_kbps: 10000,
    upload_kbps: 5000,
    amount_cents: 1990,
    psp_provider: "asaas",
    psp_payment_id: "pay_123",
    txid: TXID,
    last_psp_sync_at: null,
    pix_payload: "000201PIX",
    pix_qr_image: null,
    status: "pending",
    mac_address: MAC,
    ip_address: "192.168.0.10",
    device_type: "android",
    rescue_code: null,
    rescue_code_used_at: null,
    grace_granted_at: null,
    grace_count: 0,
    paid_at: null,
    expires_at: null,
    qr_expires_at: minutesAhead(10),
    refunded_at: null,
    settled_by: null,
    created_at: minutesAgo(1),
    ...overrides,
  };
}

function activeConfig(overrides: Partial<BranchPixConfigRow> = {}): BranchPixConfigRow {
  return {
    id: "config-1",
    company_id: "company-1",
    branch_id: BRANCH_ID,
    psp_provider: "asaas",
    access_token_encrypted: "token-teste",
    webhook_token_encrypted: "segredo-webhook",
    lynxpix_webhook_secret_encrypted: null,
    pix_key: null,
    status: "active",
    ...overrides,
  };
}

function asaasPaidBody() {
  return {
    id: "pay_123",
    status: "RECEIVED",
    value: 19.9,
    externalReference: TXID,
    paymentDate: "2026-12-06T10:30:00.000-03:00",
  };
}

function graceGrant(overrides: Row = {}): Row {
  return {
    id: "grant-1",
    device_id: "dev-1",
    username: GRACE_USER,
    mac_address: MAC,
    grant_kind: "pix_grace",
    pending_checkin: { kind: "pix_grace", pass_id: "pass-1" },
    expires_at: minutesAhead(10),
    revoked_at: null,
    ...overrides,
  };
}

function deviceRow(overrides: Row = {}): Row {
  return { id: "dev-1", router_identity: "MT-BOTECOBARAO", ...overrides };
}

function dmRow(overrides: Row = {}): Row {
  return {
    id: "dm-1",
    pass_id: "pass-1",
    txid: TXID,
    grant_id: "grant-1",
    device_id: "dev-1",
    router_identity: "MT-BOTECOBARAO",
    radius_username: GRACE_USER,
    mac_address: MAC,
    framed_ip: "192.168.0.10",
    status: "pending",
    attempts: 0,
    last_error: null,
    dm_result: null,
    error_cause: null,
    requested_at: minutesAgo(5),
    processed_at: null,
    created_at: minutesAgo(5),
    updated_at: minutesAgo(5),
    ...overrides,
  };
}

function healthyDevice(overrides: Partial<HotspotCommandDevice> = {}): HotspotCommandDevice {
  return {
    id: "dev-1",
    status: "operational",
    company_id: "company-1",
    hotspot_config_id: "config-1",
    assignment_version: 2,
    assignment_applied_version: 2,
    router_applied_status: "unblocked",
    ...overrides,
  };
}

describe("requestPixDmAfterSettle — gate + outbox", () => {
  it("cortesia ativa → pedido pending com os dados da sessão atual", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant()],
      devices: [deviceRow()],
    });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: true, requestId: expect.any(String) });
    const rows = admin._store["wifi_pix_dm_requests"];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pass_id: "pass-1",
      txid: TXID,
      grant_id: "grant-1",
      device_id: "dev-1",
      router_identity: "MT-BOTECOBARAO",
      radius_username: GRACE_USER,
      mac_address: MAC,
      framed_ip: "192.168.0.10",
      status: "pending",
    });
  });

  it("MAC do passe em minúsculo casa com o grant em maiúsculo", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass({ mac_address: "aa-bb-cc-dd-ee-ff" })],
      grants: [graceGrant()],
      devices: [deviceRow()],
    });
    const result = await requestPixDmAfterSettle(
      admin,
      pendingPass({ mac_address: "aa-bb-cc-dd-ee-ff" }),
      NOW,
    );
    expect(result.requested).toBe(true);
  });

  it("sem cortesia ativa → sem pedido", async () => {
    const admin = makeFakeAdmin({ passes: [pendingPass()], grants: [], devices: [deviceRow()] });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "no_active_grace" });
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });

  it("cortesia REVOGADA (portal já fez o handoff pago) → sem pedido", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant({ revoked_at: minutesAgo(1) })],
      devices: [deviceRow()],
    });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "no_active_grace" });
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });

  it("cortesia de OUTRO passe → sem pedido", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant({ pending_checkin: { kind: "pix_grace", pass_id: "pass-outro" } })],
      devices: [deviceRow()],
    });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "no_active_grace" });
  });

  it("mesmo pagamento duas vezes → um pedido só (UNIQUE pass+grant)", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant()],
      devices: [deviceRow()],
    });
    const first = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    const second = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(first.requested).toBe(true);
    expect(second).toEqual({ requested: false, reason: "duplicate" });
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(1);
  });

  it("RB sem registro → device_not_found, sem pedido", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant()],
      devices: [],
    });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "device_not_found" });
  });

  it("tabela sem migração → dm_unavailable, sem exceção", async () => {
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      grants: [graceGrant()],
      devices: [deviceRow()],
      failDmInsert: true,
    });
    const result = await requestPixDmAfterSettle(admin, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "dm_unavailable" });
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });

  it("dispatch nunca joga exceção (admin quebrado)", async () => {
    const broken = {
      from: () => {
        throw new Error("banco fora");
      },
    };
    const result = await dispatchPixDmAfterSettle(broken, pendingPass(), NOW);
    expect(result).toEqual({ requested: false, reason: "dm_unavailable" });
  });
});

describe("verifyAndSettlePixPass — gatilho do DM", () => {
  it("baixa aplicada → DM enfileirado; segunda baixa → duplicate sem segundo pedido", async () => {
    mockFetch(() => ({ ok: true, status: 200, body: asaasPaidBody() }));
    // O gatilho usa a hora real: a cortesia precisa estar válida AGORA,
    // não no NOW fixo dos fixtures.
    const liveGrant = graceGrant({
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      configs: [activeConfig()],
      grants: [liveGrant],
      devices: [deviceRow()],
    });
    const first = await verifyAndSettlePixPass(admin, pendingPass(), { source: "webhook" });
    expect(first.outcome).toBe("applied");
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(1);

    const second = await verifyAndSettlePixPass(admin, pendingPass(), { source: "webhook" });
    expect(second.outcome).toBe("duplicate");
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(1);
  });

  it("baixa aplicada sem cortesia → applied, sem pedido de DM", async () => {
    mockFetch(() => ({ ok: true, status: 200, body: asaasPaidBody() }));
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      configs: [activeConfig()],
      grants: [],
      devices: [deviceRow()],
    });
    const result = await verifyAndSettlePixPass(admin, pendingPass(), { source: "cron" });
    expect(result.outcome).toBe("applied");
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });

  it("PSP diz não pago → ignored, sem pedido de DM", async () => {
    mockFetch(() => ({
      ok: true,
      status: 200,
      body: { ...asaasPaidBody(), status: "PENDING" },
    }));
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      configs: [activeConfig()],
      grants: [graceGrant()],
      devices: [deviceRow()],
    });
    const result = await verifyAndSettlePixPass(admin, pendingPass(), { source: "webhook" });
    expect(result.outcome).toBe("not_verified");
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });

  it("tabela sem migração → baixa segue applied, DM vira dm_unavailable", async () => {
    mockFetch(() => ({ ok: true, status: 200, body: asaasPaidBody() }));
    const admin = makeFakeAdmin({
      passes: [pendingPass()],
      configs: [activeConfig()],
      grants: [graceGrant()],
      devices: [deviceRow()],
      failDmInsert: true,
    });
    const result = await verifyAndSettlePixPass(admin, pendingPass(), { source: "webhook" });
    expect(result.outcome).toBe("applied");
    expect(admin._store["wifi_pix_dm_requests"]).toHaveLength(0);
  });
});

describe("fallback do heartbeat", () => {
  it("pedido pendente há 5 min → script remove a sessão pelo usuário da cortesia", async () => {
    const admin = makeFakeAdmin({ dmRequests: [dmRow({ requested_at: minutesAgo(5) })] });
    const stale = await loadStalePixDmRequestForFallback(admin, "dev-1", NOW.getTime());
    expect(stale?.id).toBe("dm-1");
    const script = buildPixDmFallbackScript(stale!);
    expect(script).toContain(`/ip hotspot active remove [find user="${GRACE_USER}"]`);
    expect(script).not.toContain("host remove");
    const marked = await markPixDmRequestFallbackSent(admin, "dm-1");
    expect(marked).toBe(true);
    // 1× por pedido: a segunda carga já não devolve o mesmo pedido.
    const again = await loadStalePixDmRequestForFallback(admin, "dev-1", NOW.getTime());
    expect(again).toBeNull();
  });

  it("pedido fresco (< 2 min) → sem fallback", async () => {
    const admin = makeFakeAdmin({ dmRequests: [dmRow({ requested_at: minutesAgo(1) })] });
    const stale = await loadStalePixDmRequestForFallback(admin, "dev-1", NOW.getTime());
    expect(stale).toBeNull();
  });

  it("pedido com mais de 30 min → expira, sem fallback", async () => {
    const admin = makeFakeAdmin({ dmRequests: [dmRow({ requested_at: minutesAgo(31) })] });
    const stale = await loadStalePixDmRequestForFallback(admin, "dev-1", NOW.getTime());
    expect(stale).toBeNull();
    expect(admin._store["wifi_pix_dm_requests"][0]?.["status"]).toBe("expired");
  });

  it("usuário inválido → sem script (nunca interpolar texto arbitrário)", () => {
    expect(
      buildPixDmFallbackScript({ radius_username: 'mt_x"; /system reboot', txid: TXID }),
    ).toBeNull();
    expect(buildPixDmFallbackScript({ radius_username: "admin", txid: TXID })).toBeNull();
  });

  it("constantes do fallback: 2 min para disparar, 30 min para expirar", () => {
    expect(PIX_DM_FALLBACK_AFTER_MS).toBe(120_000);
    expect(PIX_DM_REQUEST_TTL_MS).toBe(30 * 60_000);
  });

  it("buildHotspotCommand entrega o fallback no piggyback e some na segunda chamada", async () => {
    const realNow = Date.now();
    const admin = makeFakeAdmin({
      dmRequests: [dmRow({ requested_at: new Date(realNow - 5 * 60_000).toISOString() })],
    });
    const first = await buildHotspotCommand(admin, {
      identity: "MT-BOTECOBARAO",
      commandIdFromRouter: "",
      device: healthyDevice(),
      includeRefresh: false,
    });
    expect(first).toContain(`/ip hotspot active remove [find user="${GRACE_USER}"]`);
    const second = await buildHotspotCommand(admin, {
      identity: "MT-BOTECOBARAO",
      commandIdFromRouter: "",
      device: healthyDevice(),
      includeRefresh: false,
    });
    expect(second).toBeNull();
  });

  it("buildHotspotCommand sem pedido pendente não muda nada (null no piggyback)", async () => {
    const admin = makeFakeAdmin({ dmRequests: [] });
    const result = await buildHotspotCommand(admin, {
      identity: "MT-BOTECOBARAO",
      commandIdFromRouter: "",
      device: healthyDevice(),
      includeRefresh: false,
    });
    expect(result).toBeNull();
  });
});
