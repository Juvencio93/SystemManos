/**
 * Caixa Extra — saúde da confirmação automática (Fase 1, A10).
 *
 * Cobre `interpretPixSettleHealth`: o cartão do painel do dono mostra
 * "funcionando" quando o agendamento rodou há menos de 5 min com resposta
 * 200, e alerta (problema/atenção/indisponível) quando o job sumiu, parou,
 * falhou ou não respondeu. Puro — nenhum teste toca no banco.
 */

import { describe, expect, it } from "vitest";

import { interpretPixSettleHealth, type PixSettleHealthRaw } from "./pix-settle-health";

const NOW = new Date("2026-12-06T12:00:00.000Z");

function raw(overrides: Partial<PixSettleHealthRaw> = {}): PixSettleHealthRaw {
  return {
    jobFound: true,
    schedule: "* * * * *",
    active: true,
    lastRunAt: "2026-12-06T11:59:30.000Z",
    lastRunStatus: "succeeded",
    recentResponses: [
      {
        statusCode: 200,
        created: "2026-12-06T11:59:30.000Z",
        body: JSON.stringify({
          success: true,
          checked: 2,
          settled: 0,
          refunded: 0,
          stillPending: 1,
          errors: 0,
        }),
      },
    ],
    ...overrides,
  };
}

describe("interpretPixSettleHealth", () => {
  it("rodou há menos de 1 min com 200 → ok", () => {
    const health = interpretPixSettleHealth(raw(), NOW);
    expect(health.status).toBe("ok");
    expect(health.jobFound).toBe(true);
    expect(health.active).toBe(true);
    expect(health.lastHttpStatus).toBe(200);
    expect(health.stillPending).toBe(1);
    expect(health.checked).toBe(2);
    expect(health.errors).toBe(0);
  });

  it("job não encontrado → indisponível", () => {
    const health = interpretPixSettleHealth({ jobFound: false }, NOW);
    expect(health.status).toBe("unavailable");
    expect(health.jobFound).toBe(false);
  });

  it("job desligado → problema", () => {
    const health = interpretPixSettleHealth(raw({ active: false }), NOW);
    expect(health.status).toBe("problem");
    expect(health.active).toBe(false);
  });

  it("última corrida há mais de 5 min → problema", () => {
    const health = interpretPixSettleHealth(
      raw({ lastRunAt: "2026-12-06T11:50:00.000Z" }),
      NOW,
    );
    expect(health.status).toBe("problem");
    expect(health.message).toContain("10 min");
  });

  it("resposta de outro job (sem stillPending) é ignorada — vale a da confirmação", () => {
    const health = interpretPixSettleHealth(
      raw({
        recentResponses: [
          {
            statusCode: 401,
            created: "2026-12-06T11:59:30.000Z",
            body: JSON.stringify({ error: "Unauthorized" }),
          },
          {
            statusCode: 200,
            created: "2026-12-06T11:59:30.000Z",
            body: JSON.stringify({ success: true, stillPending: 0, errors: 0 }),
          },
        ],
      }),
      NOW,
    );
    // A resposta mais recente (401) não é a da confirmação (sem stillPending);
    // a interpretação usa a resposta da confirmação (200) — ok.
    expect(health.status).toBe("ok");
    expect(health.lastHttpStatus).toBe(200);
  });

  it("resposta da confirmação com 401 → problema", () => {
    const health = interpretPixSettleHealth(
      raw({
        recentResponses: [
          {
            statusCode: 401,
            created: "2026-12-06T11:59:30.000Z",
            body: JSON.stringify({ error: "Unauthorized", stillPending: 3 }),
          },
        ],
      }),
      NOW,
    );
    expect(health.status).toBe("problem");
    expect(health.lastHttpStatus).toBe(401);
    expect(health.message).toContain("401");
  });

  it("erros na última verificação → atenção", () => {
    const health = interpretPixSettleHealth(
      raw({
        recentResponses: [
          {
            statusCode: 200,
            created: "2026-12-06T11:59:30.000Z",
            body: JSON.stringify({
              success: true,
              checked: 2,
              settled: 0,
              refunded: 0,
              stillPending: 1,
              errors: 2,
            }),
          },
        ],
      }),
      NOW,
    );
    expect(health.status).toBe("warning");
    expect(health.errors).toBe(2);
  });

  it("sem resposta da confirmação → atenção", () => {
    const health = interpretPixSettleHealth(raw({ recentResponses: [] }), NOW);
    expect(health.status).toBe("warning");
    expect(health.lastHttpStatus).toBeNull();
  });
});
