/**
 * Caixa Extra v1 — testes da Fase 2 da auditoria (o que o cliente vê).
 *
 * Cobre a parte testável em servidor: A8 (handoff validado no `create`),
 * M20 (grant-paid sem handoff fala da sessão expirada), A9 (idle-timeout
 * da cortesia 15 s → 60 s) e M14 (o status devolve o QR só com vínculo).
 *
 * A7, M13 e M15 são comportamento do componente do portal
 * (`paid-portal.tsx`: textos condicionais, toast com o motivo, contador
 * persistido) — sem harness de componente neste repo; a verificação é no
 * preview + no teste ao vivo (o fluxo pago só existe no Wi-Fi do Barão).
 */

import { describe, expect, it } from "vitest";

import { PIX_GRACE_IDLE_TIMEOUT_SECONDS } from "./pix-radius.server";
import {
  grantPixPaid,
  PIX_GRANT_LEIGO_ERRORS,
  validatePixCreateHandoff,
} from "./pix-grant.server";
import {
  PIX_PASS_LEIGO_ERRORS,
  toPublicPixPassStatus,
  type PixPassRow,
} from "./pix-pass.server";

const BRANCH_ID = "00000000-0000-4000-8000-000000000002";
const COMPANY_ID = "00000000-0000-4000-8000-000000000001";
const MAC = "AA:BB:CC:DD:EE:FF";
const TXID = "MT00ABCDEF1234567890ABCDEF12";

const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();

// ---------------------------------------------------------------------------
// Admin falso mínimo: só o que loadPixHandoff/findPixPassByTxid usam.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;

class FakeQuery {
  private filters: Array<(row: Row) => boolean> = [];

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

  async maybeSingle() {
    const rows = (this.store[this.table] ?? []).filter((row) =>
      this.filters.every((filter) => filter(row)),
    );
    return { data: rows[0] ?? null, error: null };
  }
}

function makeFakeAdmin(input: { passes?: Row[]; handoffs?: Row[] }) {
  const store: Record<string, Row[]> = {
    wifi_paid_passes: [...(input.passes ?? [])],
    hotspot_portal_handoffs: [...(input.handoffs ?? [])],
  };
  return {
    from(table: string) {
      return new FakeQuery(table, store);
    },
  } as any;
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
    psp_provider: "lynxpix",
    psp_payment_id: "chg_123",
    txid: TXID,
    last_psp_sync_at: null,
    pix_payload: "00020126pix-payload-teste",
    pix_qr_image: "iVBORw0KGgoAAAANSUhEUg==",
    status: "pending",
    mac_address: MAC,
    ip_address: "192.168.88.10",
    device_type: "android",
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

function handoffRow(overrides: Row = {}): Row {
  return {
    id: "handoff-1",
    slug: "filial-teste",
    device_id: "00000000-0000-4000-8000-000000000004",
    assignment_version: 3,
    mac_address: MAC,
    ip_address: "192.168.88.10",
    login_only_url: "http://192.168.88.1/login",
    expires_at: isoIn(10 * 60 * 1000),
    ...overrides,
  };
}

describe("Fase 2 (A8) — validatePixCreateHandoff", () => {
  it("sem handoff enviado, segue como antes (o fluxo sem portal cativo não tem handoff)", async () => {
    const admin = makeFakeAdmin({});
    expect(await validatePixCreateHandoff(admin, undefined)).toEqual({ ok: true });
    expect(await validatePixCreateHandoff(admin, null)).toEqual({ ok: true });
  });

  it("handoff válido, gera a cobrança", async () => {
    const admin = makeFakeAdmin({ handoffs: [handoffRow()] });
    expect(await validatePixCreateHandoff(admin, "handoff-1")).toEqual({ ok: true });
  });

  it("handoff expirado, bloqueia a cobrança com a mensagem da sessão expirada", async () => {
    const admin = makeFakeAdmin({
      handoffs: [handoffRow({ expires_at: isoAgo(60 * 1000) })],
    });
    const result = await validatePixCreateHandoff(admin, "handoff-1");
    expect(result).toEqual({ ok: false, message: PIX_PASS_LEIGO_ERRORS.handoffExpired });
    expect(PIX_PASS_LEIGO_ERRORS.handoffExpired).toBe(
      "Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.",
    );
  });

  it("handoff desconhecido, bloqueia do mesmo jeito", async () => {
    const admin = makeFakeAdmin({ handoffs: [handoffRow()] });
    const result = await validatePixCreateHandoff(admin, "handoff-que-nao-existe");
    expect(result.ok).toBe(false);
  });
});

describe("Fase 2 (M20) — grantPixPaid sem handoff fala da sessão expirada", () => {
  it("passe pago + handoff expirado → negado no_handoff com a mensagem certa", async () => {
    const admin = makeFakeAdmin({
      passes: [
        passRow({ status: "paid", paid_at: isoAgo(5 * 60 * 1000), expires_at: isoIn(25 * 60 * 1000) }),
      ],
      handoffs: [handoffRow({ expires_at: isoAgo(60 * 1000) })],
    });
    const outcome = await grantPixPaid(admin, {
      txid: TXID,
      macAddress: MAC,
      handoffId: "handoff-1",
    });
    expect(outcome.outcome).toBe("denied");
    if (outcome.outcome === "denied") {
      expect(outcome.reason).toBe("no_handoff");
      expect(outcome.message).toBe(
        "Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.",
      );
    }
  });

  it("a mensagem noHandoff mudou no mapa (não é mais 'Abra o portal pela rede Wi-Fi')", () => {
    expect(PIX_GRANT_LEIGO_ERRORS.noHandoff).toBe(
      "Sua sessão do portal expirou — desligue e ligue o Wi-Fi e abra o portal de novo.",
    );
  });
});

describe("Fase 2 (A9) — Idle-Timeout da cortesia", () => {
  it("15 s → 60 s (Fase 2) → 180 s (fluxo prático): o idle não pode matar a cortesia no meio do pagamento", () => {
    expect(PIX_GRACE_IDLE_TIMEOUT_SECONDS).toBe(180);
  });
});

describe("Fase 2 (M14) — toPublicPixPassStatus devolve o QR só com vínculo", () => {
  const pass = (overrides: Partial<PixPassRow> = {}) =>
    passRow(overrides) as unknown as PixPassRow;

  it("pendente + includePixPayload → payload e imagem", () => {
    const status = toPublicPixPassStatus(pass(), new Date(), { includePixPayload: true });
    expect(status.pixPayload).toBe("00020126pix-payload-teste");
    expect(status.pixQrImage).toBe("iVBORw0KGgoAAAANSUhEUg==");
  });

  it("pendente sem o flag → null (o txid sozinho não basta)", () => {
    const status = toPublicPixPassStatus(pass(), new Date());
    expect(status.pixPayload).toBeNull();
    expect(status.pixQrImage).toBeNull();
  });

  it("pago + includePixPayload → null (o QR não serve mais depois de pago)", () => {
    const status = toPublicPixPassStatus(
      pass({ status: "paid", paid_at: isoAgo(60 * 1000), expires_at: isoIn(30 * 60 * 1000) }),
      new Date(),
      { includePixPayload: true },
    );
    expect(status.pixPayload).toBeNull();
    expect(status.pixQrImage).toBeNull();
  });
});
