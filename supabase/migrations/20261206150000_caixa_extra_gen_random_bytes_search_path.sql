-- Caixa Extra v1 — hotfix do search_path de generate_pix_rescue_code().
--
-- A Fase 3 (20261206130000) trocou o gerador do código de resgate de
-- random() para gen_random_bytes() (CSPRNG), mas manteve
-- `set search_path = public` — e o pgcrypto vive no schema `extensions`
-- no Supabase, não no `public`. Resultado: TODO settle quebra com
-- 42883 ("function gen_random_bytes(integer) does not exist") e nenhum
-- pagamento pago confirma (nem cron, nem reconexão, nem polling) — o
-- passe fica em `pending` para sempre e nenhum código de resgate é
-- criado. O fix ao vivo é um ALTER; este arquivo é o registro
-- versionado dele. O corpo da função é idêntico ao da Fase 3 — só o
-- search_path muda (public + extensions cobre o pgcrypto nos dois
-- lugares onde ele pode estar instalado).
--
-- NÃO aplicar em produção sem o "publique" — o ALTER ao vivo já foi
-- feito no incidente de 06/12; esta migration é para ambientes novos.

create or replace function public.generate_pix_rescue_code()
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_alphabet text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_code text;
  v_attempts integer := 0;
  v_byte integer;
begin
  loop
    v_code := '';
    for i in 1..8 loop
      loop
        v_byte := get_byte(gen_random_bytes(1), 0);
        exit when v_byte < 248;
      end loop;
      v_code := v_code || substr(v_alphabet, (v_byte % 31) + 1, 1);
    end loop;
    exit when not exists (
      select 1 from public.wifi_paid_passes where rescue_code = v_code
    );
    v_attempts := v_attempts + 1;
    if v_attempts >= 10 then
      raise exception 'generate_pix_rescue_code: could not generate a unique rescue code';
    end if;
  end loop;
  return v_code;
end;
$$;

revoke all on function public.generate_pix_rescue_code() from public, anon, authenticated;
grant execute on function public.generate_pix_rescue_code() to service_role;
