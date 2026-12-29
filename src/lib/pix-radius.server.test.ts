/**
 * Caixa Extra v1 — testes da decisão RADIUS (PR 3).
 *
 * Cobre a tabela §6.2 (todos os casos), o fatiamento min(restante, 7200)
 * (trava 4), a cortesia 180 s / backoff 120 s / idle 180 s (travas 1 e 5),
 * a decisão de modo por filial (fail-open) e a venda só com PSP validado.
 */

import { describe, expect, it } from "vitest";

import {
  decidePixRadiusReply,
  getBranchPixMode,
  getPortalPixMode,
  isPixConfigSellable,
  PIX_GRACE_BACKOFF_SESSION_SECONDS,
  PIX_GRACE_SESSION_SECONDS,
  resolveBranchPixMode,
  slicePaidSessionSeconds,
  toPixRadiusPassState,
  type BranchPixConfigForMode,
  type PixRadiusDecisionInput,
} from "./pix-radius.server";

const NOW = new Date("2026-12-07T12:00:00Z");

function paidPass(secondsLeft: number) {
  return {
    status: "paid" as const,
    secondsLeft,
    downloadKbps: 20_000,
    uploadKbps: 10_000,
  };
}

function baseInput(overrides: Partial<PixRadiusDecisionInput> = {}): PixRadiusDecisionInput {
  return {
    mode: "pago",
    grantKind: "pix_paid",
    pass: paidPass(3600),
    branchIdleTimeoutSeconds: 120,
    branchDownloadKbps: 10_000,
    branchUploadKbps: 3_000,
    ...overrides,
  };
}

describe("slicePaidSessionSeconds (trava 4)", () => {
  it("fatia em 2 h quando o restante é maior", () => {
    expect(slicePaidSessionSeconds(24 * 3600)).toBe(7200);
    expect(slicePaidSessionSeconds(7201)).toBe(7200);
  });

  it("devolve o restante quando é menor que 2 h", () => {
    expect(slicePaidSessionSeconds(3600)).toBe(3600);
    expect(slicePaidSessionSeconds(7200)).toBe(7200);
    expect(slicePaidSessionSeconds(60)).toBe(60);
  });

  it("zera quando não há tempo restante", () => {
    expect(slicePaidSessionSeconds(0)).toBe(0);
    expect(slicePaidSessionSeconds(-30)).toBe(0);
  });
});

describe("decidePixRadiusReply — tabela §6.2", () => {
  it("caso 1: modo grátis sem passe pago → null; passe pago é honrado (M1)", () => {
    expect(decidePixRadiusReply(baseInput({ mode: "gratis", pass: { status: "pending", secondsLeft: 0, downloadKbps: null, uploadKbps: null } }))).toBeNull();
    expect(decidePixRadiusReply(baseInput({ mode: "gratis", pass: paidPass(3600) }))?.sessionTimeoutSeconds).toBe(3600);
  });

  it("caso 2: cortesia válida → 180 s, idle 180 s, 2M/2M", () => {
    const reply = decidePixRadiusReply(
      baseInput({
        grantKind: "pix_grace",
        pass: { status: "pending", secondsLeft: 0, downloadKbps: null, uploadKbps: null },
      }),
    );
    expect(reply).toEqual({
      sessionTimeoutSeconds: PIX_GRACE_SESSION_SECONDS,
      idleTimeoutSeconds: 180,
      downloadKbps: 2048,
      uploadKbps: 2048,
    });
  });

  it("caso 2 (backoff): cortesia em pico → 120 s, resto igual", () => {
    const reply = decidePixRadiusReply(
      baseInput({
        grantKind: "pix_grace",
        pass: { status: "pending", secondsLeft: 0, downloadKbps: null, uploadKbps: null },
        graceSessionSeconds: PIX_GRACE_BACKOFF_SESSION_SECONDS,
      }),
    );
    expect(reply?.sessionTimeoutSeconds).toBe(120);
    expect(reply?.idleTimeoutSeconds).toBe(180);
    expect(reply?.downloadKbps).toBe(2048);
  });

  it("caso 2 → 3: pagamento confirmou durante a cortesia → resposta do passe", () => {
    const reply = decidePixRadiusReply(
      baseInput({ grantKind: "pix_grace", pass: paidPass(3600) }),
    );
    expect(reply).toEqual({
      sessionTimeoutSeconds: 3600,
      idleTimeoutSeconds: 180,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
    });
  });

  it("caso 3: passe pago ativo → min(restante, 7200) + idle e banda do passe", () => {
    expect(decidePixRadiusReply(baseInput({ pass: paidPass(24 * 3600) }))).toEqual({
      sessionTimeoutSeconds: 7200,
      idleTimeoutSeconds: 180,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
    });
    expect(decidePixRadiusReply(baseInput({ pass: paidPass(1800) }))).toEqual({
      sessionTimeoutSeconds: 1800,
      idleTimeoutSeconds: 180,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
    });
  });

  it("caso 3: snapshot vazio herda a banda da filial", () => {
    const reply = decidePixRadiusReply(
      baseInput({
        pass: { status: "paid", secondsLeft: 3600, downloadKbps: null, uploadKbps: null },
      }),
    );
    expect(reply?.downloadKbps).toBe(10_000);
    expect(reply?.uploadKbps).toBe(3_000);
  });

  it("caso 5: modo pago + grant de lead → null (portal pago assume)", () => {
    expect(decidePixRadiusReply(baseInput({ grantKind: "lead" }))).toBeNull();
  });

  it("caso 5: modo pago + grant pago sem passe → null", () => {
    expect(decidePixRadiusReply(baseInput({ pass: null }))).toBeNull();
    expect(
      decidePixRadiusReply(
        baseInput({
          grantKind: "pix_grace",
          pass: { status: "expired", secondsLeft: 0, downloadKbps: null, uploadKbps: null },
        }),
      ),
    ).toBeNull();
  });

  it("caso 6: passe refundado → null (acesso cai na renovação)", () => {
    expect(
      decidePixRadiusReply(
        baseInput({
          pass: { status: "refunded", secondsLeft: 3600, downloadKbps: 20_000, uploadKbps: 10_000 },
        }),
      ),
    ).toBeNull();
    expect(
      decidePixRadiusReply(
        baseInput({
          grantKind: "pix_grace",
          pass: { status: "refunded", secondsLeft: 3600, downloadKbps: null, uploadKbps: null },
        }),
      ),
    ).toBeNull();
  });

  it("passe pago expirado → null", () => {
    expect(decidePixRadiusReply(baseInput({ pass: paidPass(0) }))).toBeNull();
  });
});

describe("isPixConfigSellable / resolveBranchPixMode (fail-open)", () => {
  const sellable: BranchPixConfigForMode = {
    status: "active",
    psp_provider: "asaas",
    access_token_encrypted: "enc:v1:xxx",
    manual_override: true,
    auto_schedule: null,
    timezone: "America/Sao_Paulo",
  };

  it("vende com PSP validado e manual ligado", () => {
    expect(isPixConfigSellable(sellable)).toBe(true);
    expect(resolveBranchPixMode(sellable, NOW)).toBe("pago");
  });

  it("não vende sem config, com PSP pendente, sem token ou com EFI", () => {
    expect(isPixConfigSellable(null)).toBe(false);
    expect(isPixConfigSellable({ ...sellable, status: "pending" })).toBe(false);
    expect(isPixConfigSellable({ ...sellable, status: "error" })).toBe(false);
    expect(isPixConfigSellable({ ...sellable, access_token_encrypted: null })).toBe(false);
    expect(isPixConfigSellable({ ...sellable, psp_provider: "efi" })).toBe(false);
    expect(isPixConfigSellable({ ...sellable, psp_provider: null })).toBe(false);
    expect(isPixConfigSellable({ ...sellable, psp_provider: "outro" })).toBe(false);
    expect(resolveBranchPixMode({ ...sellable, status: "pending" }, NOW)).toBe("gratis");
  });

  it("vende com Mercado Pago validado", () => {
    expect(isPixConfigSellable({ ...sellable, psp_provider: "mercadopago" })).toBe(true);
  });

  it("manual desligado e sem agenda → grátis mesmo com PSP válido", () => {
    expect(
      resolveBranchPixMode({ ...sellable, manual_override: false, auto_schedule: null }, NOW),
    ).toBe("gratis");
  });
});

describe("getBranchPixMode", () => {
  function fakeAdmin(config: BranchPixConfigForMode | null) {
    return {
      from: () => ({
        select: () => ({
          // findBranchPixConfig: eq(company_id) + eq(branch_id).
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: config, error: null }),
            }),
          }),
        }),
      }),
    };
  }

  const UNIT = { companyId: "company-1", branchId: "branch-1" };

  it("devolve pago com config vendável e manual ligado", async () => {
    const { mode } = await getBranchPixMode(
      fakeAdmin({
        status: "active",
        psp_provider: "asaas",
        access_token_encrypted: "enc:v1:xxx",
        manual_override: true,
        auto_schedule: null,
        timezone: "America/Sao_Paulo",
      }),
      UNIT,
      NOW,
    );
    expect(mode).toBe("pago");
  });

  it("fail-open: sem config ou erro de banco → grátis", async () => {
    expect((await getBranchPixMode(fakeAdmin(null), UNIT, NOW)).mode).toBe("gratis");
    const throwing = {
      from: () => {
        throw new Error("banco fora do ar");
      },
    };
    expect((await getBranchPixMode(throwing, UNIT, NOW)).mode).toBe("gratis");
  });
});

describe("getPortalPixMode — empresa usa a sede", () => {
  const sellable: BranchPixConfigForMode = {
    status: "active",
    psp_provider: "lynxpix",
    access_token_encrypted: "enc:v1:xxx",
    manual_override: true,
    auto_schedule: null,
    timezone: "America/Sao_Paulo",
  };

  function portalFakeAdmin(opts: {
    headquartersBranchId: string | null;
    config: BranchPixConfigForMode | null;
    throwOn?: "branches" | "configs";
  }) {
    return {
      from: (table: string) => {
        if (table === "branches") {
          if (opts.throwOn === "branches") throw new Error("banco fora do ar");
          // Duas leituras passam por aqui: `resolveBillingUnit` (por id,
          // devolve id/company_id/is_headquarters) e
          // `getHeadquartersBranchId` (por company_id + is_headquarters,
          // devolve só o id). A cadeia registra os filtros e o
          // `maybeSingle` responde conforme a leitura.
          const filters: Array<{ column: string; value: unknown }> = [];
          const chain: Record<string, unknown> = {
            eq: (column: string, value: unknown) => {
              filters.push({ column, value });
              return chain;
            },
            order: () => chain,
            limit: () => chain,
            maybeSingle: async () => {
              const byId = filters.find((filter) => filter.column === "id");
              if (byId) {
                const id = String(byId.value);
                return {
                  data: {
                    id,
                    company_id: "company-1",
                    is_headquarters: id === opts.headquartersBranchId,
                  },
                  error: null,
                };
              }
              return {
                data: opts.headquartersBranchId
                  ? { id: opts.headquartersBranchId }
                  : null,
                error: null,
              };
            },
          };
          return { select: () => chain };
        }
        if (opts.throwOn === "configs") throw new Error("banco fora do ar");
        return {
          select: () => ({
            // findBranchPixConfig: eq(company_id) + eq(branch_id).
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: opts.config, error: null }),
              }),
            }),
          }),
        };
      },
    };
  }

  it("filial inalterada: usa a própria config", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: sellable }),
      { kind: "branch", id: "branch-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("pago");
    expect(result.branchId).toBe("branch-1");
    expect(result.paidSource).toBe("manual");
  });

  it("empresa com sede paga → pago, com os planos da sede", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: sellable }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("pago");
    expect(result.branchId).toBe("branch-sede");
    expect(result.paidSource).toBe("manual");
  });

  it("modo pago automático (fora do horário) → paidSource auto", async () => {
    // NOW é segunda 09:00 BRT; a janela 18:00–23:00 não cobre — pago pela agenda.
    const auto: BranchPixConfigForMode = {
      ...sellable,
      manual_override: false,
      auto_schedule: { mon: { open: "18:00", close: "23:00" } },
    };
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: auto }),
      { kind: "branch", id: "branch-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("pago");
    expect(result.paidSource).toBe("auto");
  });

  it("modo grátis (dentro do horário) → paidSource null", async () => {
    // NOW é segunda 09:00 BRT, dentro da janela 08:00–18:00 — grátis.
    const auto: BranchPixConfigForMode = {
      ...sellable,
      manual_override: false,
      auto_schedule: { mon: { open: "08:00", close: "18:00" } },
    };
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: auto }),
      { kind: "branch", id: "branch-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("gratis");
    expect(result.paidSource).toBeNull();
  });

  it("empresa sem sede → grátis", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: null, config: sellable }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("gratis");
    expect(result.branchId).toBeNull();
  });

  it("empresa com sede sem config → grátis (fail-open)", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: null }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("gratis");
    expect(result.branchId).toBe("branch-sede");
  });

  it("empresa com sede e PSP não validado → grátis", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({
        headquartersBranchId: "branch-sede",
        config: { ...sellable, status: "error" },
      }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("gratis");
  });

  it("evento nunca vende", async () => {
    const result = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: sellable }),
      { kind: "event", id: "event-1", companyId: "company-1" },
      NOW,
    );
    expect(result.mode).toBe("gratis");
    expect(result.branchId).toBeNull();
  });

  it("fail-open: erro de banco na sede ou na config → grátis", async () => {
    const noHq = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: null, config: sellable, throwOn: "branches" }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(noHq.mode).toBe("gratis");
    const noConfig = await getPortalPixMode(
      portalFakeAdmin({ headquartersBranchId: "branch-sede", config: null, throwOn: "configs" }),
      { kind: "company", id: "company-1", companyId: "company-1" },
      NOW,
    );
    expect(noConfig.mode).toBe("gratis");
  });
});

describe("toPixRadiusPassState", () => {
  it("calcula os segundos restantes a partir de expires_at", () => {
    const state = toPixRadiusPassState(
      {
        id: "pass-1",
        status: "paid",
        download_kbps: 20_000,
        upload_kbps: 10_000,
        expires_at: new Date(NOW.getTime() + 3600 * 1000).toISOString(),
      },
      NOW,
    );
    expect(state).toEqual({
      status: "paid",
      secondsLeft: 3600,
      downloadKbps: 20_000,
      uploadKbps: 10_000,
    });
  });

  it("null quando não há passe; zero quando expirado", () => {
    expect(toPixRadiusPassState(null, NOW)).toBeNull();
    const state = toPixRadiusPassState(
      {
        id: "pass-1",
        status: "paid",
        download_kbps: null,
        upload_kbps: null,
        expires_at: new Date(NOW.getTime() - 1000).toISOString(),
      },
      NOW,
    );
    expect(state?.secondsLeft).toBe(0);
  });
});
