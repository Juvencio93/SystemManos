import { createFileRoute } from "@tanstack/react-router";
import { settlePendingPixPasses } from "@/lib/pix-pass.server";

/**
 * Confirmação automática do Caixa Extra (PR #267). Disparada pelo cron
 * da Vercel (vercel.json: a cada 1 min) com o mesmo `CRON_SECRET` da
 * sincronização de faturamento e da varredura de órfãos.
 *
 * Por que o cron existe: a confirmação do pagamento dependia SÓ da página
 * do portal fazendo polling — e a página morre quando a cortesia dá
 * internet (o Android fecha o navegador do portal cativo; o cliente paga
 * no banco e não há página para voltar e confirmar). O cron confere os
 * passes pendentes direto na API do PSP e dá baixa sozinho; ao reconectar,
 * o portal já encontra o passe pago e libera o tempo cheio (tela
 * `alreadyPaid`, que reconecta sozinha). O polling do portal continua como
 * caminho rápido (tela de sucesso na hora); o cron é a rede de segurança.
 *
 * A passada é idempotente e segura para rodar junto com o polling: a
 * verificação usa o claim de 8 s e a baixa (`settle_pix_pass`) é
 * idempotente. Falha de um passe não trava os outros.
 *
 * Dá para rodar à mão (teste no preview): `curl -H "Authorization:
 * Bearer <CRON_SECRET>" https://<preview>/api/public/pix-pass-settle-pending`
 * — a resposta traz o resumo (conferidos, baixados, ainda pendentes).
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
          const summary = await settlePendingPixPasses(supabaseAdmin as any);
          console.log("[pix-pass-settle-pending] summary:", summary);
          return new Response(JSON.stringify({ success: true, ...summary }), {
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
