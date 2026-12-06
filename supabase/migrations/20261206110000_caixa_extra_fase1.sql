-- Caixa Extra — Fase 1 da auditoria (06/12/2026)
--
--   A6  segredo do webhook LynxPix (whsec_…) colado pelo dono:
--       branch_pix_configs.lynxpix_webhook_secret_encrypted (cifrado no app).
--   A10 saúde da confirmação automática + agendamento por Vault:
--       pix_settle_health() (SECURITY DEFINER, só service_role) e o job
--       pix-pass-settle-pending recriado lendo o segredo do Vault, não
--       mais literal no comando.
--
-- ORDEM DE APLICAÇÃO (importante): o segredo `cron_secret` PRECISA estar
-- no Vault ANTES desta migration — senão o job novo passa a receber 401
-- em todas as corridas. Passos: (1) girar o CRON_SECRET (Vercel +
-- redeploy) e gravar o MESMO valor no Vault:
--   insert into vault.secrets (name, secret) values ('cron_secret', '<novo valor>');
-- (2) aplicar esta migration no SQL Editor; (3) conferir o job e a
-- primeira corrida (cron.job_run_details + net._http_response → 200).
-- O valor antigo do CRON_SECRET não é recuperável (a Vercel não revela
-- segredo salvo) — por isso a rotação é obrigatória nesta única vez.
-- Daqui em diante, a rotação é só: girar na Vercel + atualizar o Vault;
-- o job não muda mais.

-- ---------------------------------------------------------------------------
-- A6: coluna do segredo do webhook LynxPix
-- ---------------------------------------------------------------------------
alter table public.branch_pix_configs
  add column if not exists lynxpix_webhook_secret_encrypted text;

-- ---------------------------------------------------------------------------
-- A10: pix_settle_health() — saúde da confirmação automática
--
-- Devolve um JSON com: jobFound, schedule, active, lastRunAt,
-- lastRunStatus e recentResponses (as 5 últimas respostas do pg_net, com
-- status, data e corpo truncado). O app interpreta em linguagem leiga
-- (src/lib/pix-settle-health.ts). Só service_role executa.
-- ---------------------------------------------------------------------------
create or replace function public.pix_settle_health()
returns jsonb
language plpgsql
security definer
set search_path = public, cron, net
as $$
declare
  v_job record;
  v_last_run record;
  v_responses jsonb;
begin
  select jobid, jobname, schedule, active
  into v_job
  from cron.job
  where jobname = 'pix-pass-settle-pending'
  order by jobid
  limit 1;

  if v_job is null then
    return jsonb_build_object('jobFound', false);
  end if;

  select start_time, status
  into v_last_run
  from cron.job_run_details
  where jobid = v_job.jobid
  order by start_time desc
  limit 1;

  select jsonb_agg(
    jsonb_build_object(
      'statusCode', status_code,
      'created', created,
      'body', left(content, 2000)
    )
    order by id desc
  )
  into v_responses
  from (
    select id, status_code, created, content
    from net._http_response
    order by id desc
    limit 5
  ) r;

  return jsonb_build_object(
    'jobFound', true,
    'schedule', v_job.schedule,
    'active', v_job.active,
    'lastRunAt', v_last_run.start_time,
    'lastRunStatus', v_last_run.status,
    'recentResponses', coalesce(v_responses, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.pix_settle_health() from public, anon, authenticated;
grant execute on function public.pix_settle_health() to service_role;

-- ---------------------------------------------------------------------------
-- A10: job pix-pass-settle-pending com o segredo lido do Vault
--
-- Antes: o comando embutia o CRON_SECRET literal — na próxima rotação o
-- job passava a receber 401 silencioso. Agora o job lê o segredo do
-- Vault a cada corrida (`vault.decrypted_secrets`, nome 'cron_secret'):
-- girar o segredo é só atualizar a Vercel e o Vault, sem tocar no job.
-- ---------------------------------------------------------------------------
select cron.unschedule('pix-pass-settle-pending');

select cron.schedule(
  'pix-pass-settle-pending',
  '* * * * *',
  $job$
  select net.http_get(
    'https://manostech-system.com.br/api/public/pix-pass-settle-pending',
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'cron_secret'
        limit 1
      )
    )
  );
  $job$
);
