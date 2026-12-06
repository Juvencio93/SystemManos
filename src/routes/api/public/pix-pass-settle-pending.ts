import { timingSafeEqual } from "node:crypto";

import { createFileRoute } from "@tanstack/react-router";
import { purgeExpiredPixData, settlePendingPixPasses } from "@/lib/pix-pass.server";

/** Comparação em tempo constante (Fase 3, item 18 — B4): `!==` vaza o
 * tamanho do segredo pelo tempo da comparação. */
function authorizationMatches(authorization: string | null, secret: string): boolean {
  const expected = `Bearer ${secret}`;
  const received = Buffer.from(authorization ?? "");
  const expectedBuf = Buffer.from(expected);
  if (received.length !== expectedBuf.length) return false;
  return timingSafeEqual(received, expectedBuf);
}

/**
 * Confirmação automática do Caixa Extra (PR #267) — gatilho manual.
 *
 * Por que existe: a confirmação do pagamento dependia SÓ da página do
 * portal fazendo polling — e a página morre quando a cortesia dá
 * internet (o Android fecha o navegador do portal cativo; o cliente paga
 * no banco e não há página para voltar e confirmar).
 *
 * O caminho principal da confirmação é a RECONEXÃO: ao abrir o portal,
 * o servidor verifica o passe pendente do MAC na API do PSP e dá baixa
 * se pago (`getPaidPortalData`, em portal.functions.ts) — aí o portal já
 * encontra o passe pago e libera o tempo cheio (tela `alreadyPaid`, que
 * reconecta sozinha). O polling do portal continua como caminho rápido
 * (tela de sucesso na hora).
 *
 * Esta rota é a rede de segurança manual: dá para rodar à mão com o
 * `CRON_SECRET` (mesmo dos outros crons) e conferir os pendentes —
 * `curl -H "Authorization: Bearer <CRON_SECRET>"
 * https://<host>/api/public/pix-pass-settle-pending` — a resposta traz o
 * resumo (conferidos, baixados, ainda pendentes). Um cron de 1 min da
 * Vercel NÃO é possível aqui: a conta é Hobby e o deploy rejeita
 * qualquer cron mais frequente que diário ("Hobby accounts are limited
 * to daily cron jobs"). Se um dia subir para o Pro, basta repor a
 * entrada no vercel.json apontando para esta rota.
 *
 * A passada é idempotente e segura para rodar junto com o polling: a
 * verificação usa o claim de 30 s e a baixa (`settle_pix_pass`) é
 * idempotente. Falha de um passe não trava os outros.
 */
export const Route = createFileRoute("/api/public/pix-pass-settle-pending")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const cronSecret = process.env["CRON_SECRET"];
        const authorization = request.headers.get("authorization");

        if (!cronSecret) {
          console.error("[pix-pass-settle-pending] CRON_SECRET is not configured");
          return new Response(
            JSON.stringify({ error: "Serviço temporariamente indisponível." }),
            {
              status: 503,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (!authorizationMatches(authorization, cronSecret)) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        try {
          const { supabaseAdmin } = await import(
            "@/integrations/supabase/client.server"
          );
          const summary = await settlePendingPixPasses(supabaseAdmin as any);
          // Expurgo (Fase 3, item 18 — B2): roda na mesma passada do job.
          const purged = await purgeExpiredPixData(supabaseAdmin as any);
          console.log("[pix-pass-settle-pending] summary:", { ...summary, ...purged });
          return new Response(JSON.stringify({ success: true, ...summary, ...purged }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        } catch (error) {
          console.error("[pix-pass-settle-pending] failed:", error);
          return new Response(
            JSON.stringify({
              error: "Não foi possível conferir os pagamentos pendentes.",
            }),
            {
              status: 500,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
      },
    },
  },
});
