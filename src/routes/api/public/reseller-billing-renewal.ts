import { createFileRoute } from "@tanstack/react-router";
import {
  runResellerBillingRenewal,
  type BillingAdminClient,
} from "@/lib/reseller-billing-renewal.server";

/**
 * Renovação do ciclo de faturamento da revenda (Bloco 2). Disparada pelo
 * cron da Vercel (vercel.json: todo dia 03:30 BRT) com o mesmo
 * `CRON_SECRET` da sincronização de faturamento e da varredura de órfãos.
 *
 * O que a passada faz (uma transição por empresa):
 * - Período vencido com saldo: debita 1 crédito (FIFO), cycle+1,
 *   period_end +30d, segue active.
 * - Período vencido sem saldo: past_due + carência de 5 dias (Wi-Fi segue).
 * - Carência vencida sem saldo: suspended (bloqueia novos check-ins).
 * - Carência/suspensa com saldo de novo: renova sozinha e volta a active.
 *
 * SEGURO ir para produção antes da migration (20261130120000): sem as
 * colunas/tabela/RPC, o motor responde `{ available: false }` e a rota
 * devolve 200 com `available: false` — nada é debitado nem alterado.
 * Depois que a migration é aplicada (SQL Editor, na tela do Gabriel),
 * a próxima passada já processa as empresas vencidas — inclusive as
 * que venceram antes da migration (backfill: period_end = created_at +
 * 30 dias). Não há flag de dry-run: o débito é a função do job.
 *
 * Dá para rodar à mão (teste no preview): `curl -H "Authorization:
 * Bearer <CRON_SECRET>" https://<preview>/api/public/reseller-billing-renewal`
 * — a resposta traz o resumo (renovadas, em carência, suspensas).
 */
export const Route = createFileRoute("/api/public/reseller-billing-renewal")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const cronSecret = process.env["CRON_SECRET"];
        const authorization = request.headers.get("authorization");

        if (!cronSecret) {
          console.error("[reseller-billing-renewal] CRON_SECRET is not configured");
          return new Response(
            JSON.stringify({ error: "Serviço temporariamente indisponível." }),
            {
              status: 503,
              headers: { "Content-Type": "application/json" },
            },
          );
        }

        if (authorization !== `Bearer ${cronSecret}`) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }

        try {
          const { supabaseAdmin } = await import(
            "@/integrations/supabase/client.server"
          );
          const summary = await runResellerBillingRenewal(
            supabaseAdmin as unknown as BillingAdminClient,
          );
          console.log("[reseller-billing-renewal] summary:", summary);
          return new Response(JSON.stringify({ success: true, ...summary }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        } catch (error) {
          console.error("[reseller-billing-renewal] failed:", error);
          return new Response(
            JSON.stringify({
              error: "Não foi possível concluir a renovação dos ciclos.",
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
