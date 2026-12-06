/**
 * Saúde da confirmação automática do Caixa Extra (Fase 1, A10).
 *
 * O agendamento de 1 min (pg_cron) confirma os pagamentos sozinho. Se ele
 * parar, quem percebe é o cliente — pagamento confirmado no banco, Wi-Fi
 * não liberado, e ninguém é avisado. Esta leitura (via RPC
 * `pix_settle_health`, SECURITY DEFINER) alimenta o cartão de saúde do
 * painel do dono: última verificação, resposta e pendentes.
 *
 * `interpretPixSettleHealth` é pura (testável sem banco): recebe o JSON
 * da RPC e devolve o estado em linguagem leiga.
 */

export type PixSettleHealthStatus = "ok" | "warning" | "problem" | "unavailable";

export type PixSettleHealth = {
  jobFound: boolean;
  active: boolean;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  lastHttpStatus: number | null;
  lastHttpAt: string | null;
  stillPending: number | null;
  checked: number | null;
  errors: number | null;
  status: PixSettleHealthStatus;
  message: string;
};

/** O que a RPC `pix_settle_health()` devolve (JSON). */
export type PixSettleHealthRaw = {
  jobFound?: boolean;
  schedule?: string | null;
  active?: boolean | null;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  recentResponses?:
    | Array<{ statusCode?: number | null; created?: string | null; body?: string | null }>
    | null;
};

/** O agendamento roda a cada 1 min: sem corrida há mais de 5 min, está parado. */
export const PIX_SETTLE_HEALTH_STALE_MINUTES = 5;

export function interpretPixSettleHealth(
  raw: PixSettleHealthRaw | null | undefined,
  now: Date = new Date(),
): PixSettleHealth {
  const empty: Omit<PixSettleHealth, "status" | "message"> = {
    jobFound: false,
    active: false,
    lastRunAt: null,
    lastRunStatus: null,
    lastHttpStatus: null,
    lastHttpAt: null,
    stillPending: null,
    checked: null,
    errors: null,
  };
  if (!raw || !raw.jobFound) {
    return {
      ...empty,
      status: "unavailable",
      message:
        "Não encontrei o agendamento da confirmação automática. Se um pagamento não confirmar sozinho, avise o suporte.",
    };
  }

  const lastRunAt = raw.lastRunAt ?? null;
  const lastRunMs = lastRunAt ? Date.parse(lastRunAt) : NaN;
  const ageMin = Number.isFinite(lastRunMs)
    ? Math.max(0, Math.floor((now.getTime() - lastRunMs) / 60_000))
    : null;

  // A resposta da rota de confirmação é a única com `stillPending` no
  // corpo — as outras respostas do pg_net (backup etc.) são ignoradas.
  let settle: {
    statusCode: number | null;
    created: string | null;
    stillPending: number | null;
    checked: number | null;
    errors: number | null;
  } | null = null;
  for (const resp of raw.recentResponses ?? []) {
    try {
      const body = resp.body ? JSON.parse(resp.body) : null;
      if (body && typeof body === "object" && typeof body.stillPending === "number") {
        settle = {
          statusCode: resp.statusCode ?? null,
          created: resp.created ?? null,
          stillPending: body.stillPending,
          checked: typeof body.checked === "number" ? body.checked : null,
          errors: typeof body.errors === "number" ? body.errors : null,
        };
        break;
      }
    } catch {
      // Corpo não-JSON: não é a resposta da confirmação — ignora.
    }
  }

  const active = raw.active === true;
  const common: Omit<PixSettleHealth, "status" | "message"> = {
    jobFound: true,
    active,
    lastRunAt,
    lastRunStatus: raw.lastRunStatus ?? null,
    lastHttpStatus: settle?.statusCode ?? null,
    lastHttpAt: settle?.created ?? null,
    stillPending: settle?.stillPending ?? null,
    checked: settle?.checked ?? null,
    errors: settle?.errors ?? null,
  };

  if (!active) {
    return {
      ...common,
      status: "problem",
      message:
        "A confirmação automática está desligada — os pagamentos só confirmam quando o cliente volta ao portal. Avise o suporte.",
    };
  }
  if (ageMin === null || ageMin > PIX_SETTLE_HEALTH_STALE_MINUTES) {
    return {
      ...common,
      status: "problem",
      message:
        ageMin === null
          ? "O agendamento nunca rodou. Avise o suporte."
          : `A última verificação foi há ${ageMin} min — a confirmação automática pode estar parada. Avise o suporte.`,
    };
  }
  if (!settle) {
    return {
      ...common,
      status: "warning",
      message:
        "O agendamento rodou, mas não encontrei a resposta da última verificação. Se um pagamento demorar para confirmar, avise o suporte.",
    };
  }
  if (settle.statusCode !== 200) {
    return {
      ...common,
      status: "problem",
      message: `A última verificação falhou (resposta ${settle.statusCode ?? "?"}). Os pagamentos podem não estar confirmando sozinhos. Avise o suporte.`,
    };
  }
  if ((settle.errors ?? 0) > 0) {
    return {
      ...common,
      status: "warning",
      message: `A última verificação teve ${settle.errors} erro(s) — a maioria dos pagamentos confirmou, mas vale avisar o suporte.`,
    };
  }
  return {
    ...common,
    status: "ok",
    message: `Funcionando — última verificação há ${ageMin === 0 ? "menos de 1 min" : `${ageMin} min`}${settle.stillPending !== null ? `, ${settle.stillPending} pagamento(s) aguardando` : ""}.`,
  };
}
