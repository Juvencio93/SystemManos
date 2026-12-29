-- Caixa Extra — reconciliação do DM (A1): pedido failed/expired não pode
-- bloquear para sempre um novo pedido do mesmo passe+grant. O unique vira
-- parcial: só um pedido ATIVO (pending/processing) ou já cumprido
-- (done/fallback_sent) por passe+grant; failed/expired liberam requeue
-- pela varredura de reconciliação do cron de settle.
drop index if exists public.wifi_pix_dm_requests_pass_grant_uidx;
create unique index if not exists wifi_pix_dm_requests_pass_grant_active_uidx
  on public.wifi_pix_dm_requests (pass_id, grant_id)
  where status in ('pending', 'processing', 'done', 'fallback_sent');
