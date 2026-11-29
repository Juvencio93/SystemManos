-- Adapter UniFi — Fase 1 (Piloto): portal externo + Controller API.
--
-- Três tabelas novas:
--   unifi_controllers — um controller por revenda (multi-site, o modelo
--     central do provedor) ou por empresa (controller individual do
--     cliente). Duas credenciais, com escopos separados:
--       manostech-op  (op_*): Hotspot Operator restrito ao site, salva
--         cifrada (AES-256-GCM) e usada no dia a dia (authorize-guest).
--       manostech-prov (prov_*): admin do controller, usada SÓ na criação
--         do site. Pode nem ser salva (uso em memória + descarte); se o
--         revendedor optar por salvar, fica isolada nestas colunas.
--     last_health_* registra o último teste de saúde (login + sysinfo) e a
--     última falha de autorização no check-in.
--   unifi_sites — um site por empresa (ou filial) dentro de um controller:
--     site_name é o identificador do site no controller (derivado do slug
--     da empresa), ap_macs são os APs adotados naquele site (GIN para a
--     busca por MAC do AP na hora do check-in).
--   unifi_checkin_idempotency — trava de 30s por (empresa, MAC do
--     visitante): o portal cativo do iPhone/Android dispara 2–3 pedidos
--     quase juntos ao conectar; sem ela, o check-in duplicaria o lead e
--     dispararia 2 authorize-guest seguidos no controller.
--
-- RLS: mesmo padrão das tabelas de disparos e réguas — ENABLE ROW LEVEL
-- SECURITY sem policies (nega tudo exceto service_role; acesso só via
-- server functions). Não há policies baseadas em company_id/branch_id.
--
-- Aplicação: esta migration vai NO PR como arquivo e é aplicada no merge
-- (não foi aplicada no banco ao vivo aqui).

-- 1. Controllers UniFi.
CREATE TABLE IF NOT EXISTS public.unifi_controllers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reseller_id uuid NULL REFERENCES public.resellers(id) ON DELETE CASCADE,
  company_id uuid NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  base_url text NOT NULL,
  is_unifi_os boolean NOT NULL DEFAULT false,
  allow_self_signed boolean NOT NULL DEFAULT false,
  op_username_enc text NOT NULL,
  op_password_enc text NOT NULL,
  prov_username_enc text NULL,
  prov_password_enc text NULL,
  last_health_status text NULL,
  last_health_checked_at timestamptz NULL,
  last_health_error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT unifi_controllers_owner_check CHECK (
    reseller_id IS NOT NULL OR company_id IS NOT NULL
  )
);

COMMENT ON COLUMN public.unifi_controllers.base_url IS 'URL HTTPS do controller (ex.: https://unifi.provedor.com.br:8443).';
COMMENT ON COLUMN public.unifi_controllers.is_unifi_os IS 'true = UniFi OS (UDM: /api/auth/login + /proxy/network/api/...); false = controller legado (/api/login + /api/s/...). Detectado automaticamente no login e corrigido quando o controller responde 404 no caminho errado.';
COMMENT ON COLUMN public.unifi_controllers.allow_self_signed IS 'Aceitar certificado autoassinado do controller (comum em controller próprio). Só vale para este controller, nunca global.';
COMMENT ON COLUMN public.unifi_controllers.op_username_enc IS 'Usuário manostech-op (Hotspot Operator restrito ao site), cifrado com AES-256-GCM.';
COMMENT ON COLUMN public.unifi_controllers.prov_username_enc IS 'Usuário manostech-prov (admin do controller), cifrado. NULL = não salvo (uso em memória só na criação do site).';
COMMENT ON COLUMN public.unifi_controllers.last_health_status IS 'Último estado conhecido: ok, unreachable ou auth_error.';

ALTER TABLE public.unifi_controllers ENABLE ROW LEVEL SECURITY;

-- 2. Sites UniFi (um por empresa/filial dentro de um controller).
CREATE TABLE IF NOT EXISTS public.unifi_sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  controller_id uuid NOT NULL REFERENCES public.unifi_controllers(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  branch_id uuid NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  site_name text NOT NULL,
  site_desc text NULL,
  ap_macs text[] NOT NULL DEFAULT '{}',
  provisioning_status text NOT NULL DEFAULT 'pending'
    CHECK (provisioning_status IN ('pending', 'provisioned', 'manual_pending', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT unifi_sites_controller_site_unique UNIQUE (controller_id, site_name)
);

COMMENT ON COLUMN public.unifi_sites.site_name IS 'Identificador do site no controller (derivado do slug da empresa). É o $site da rota /guest/s/$site.';
COMMENT ON COLUMN public.unifi_sites.site_desc IS 'Descrição do site no controller (nome da empresa); usada para localizar o site criado via API.';
COMMENT ON COLUMN public.unifi_sites.ap_macs IS 'MACs dos APs adotados neste site, normalizados (AA:BB:CC:DD:EE:FF).';
COMMENT ON COLUMN public.unifi_sites.provisioning_status IS 'pending = aguardando; provisioned = site criado + guest_access configurado via API; manual_pending = sem credencial de provisionamento (o técnico configura na mão com o guia); failed = a API devolveu erro.';

CREATE INDEX IF NOT EXISTS idx_unifi_sites_ap_macs
  ON public.unifi_sites USING GIN (ap_macs);

ALTER TABLE public.unifi_sites ENABLE ROW LEVEL SECURITY;

-- 3. Idempotência do check-in UniFi (trava de 30s).
CREATE TABLE IF NOT EXISTS public.unifi_checkin_idempotency (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  client_mac text NOT NULL,
  status text NOT NULL CHECK (status IN ('authorized', 'controller_unreachable', 'in_progress')),
  grant_id uuid NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 seconds'),
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON COLUMN public.unifi_checkin_idempotency.status IS 'in_progress = check-in em andamento (não duplicar); authorized = visitante liberado nesta janela; controller_unreachable = lead salvo mas o controller não respondeu.';
COMMENT ON COLUMN public.unifi_checkin_idempotency.grant_id IS 'Reservado para vínculo futuro com a liberação; NULL na Fase 1 (não há grant UniFi).';

CREATE INDEX IF NOT EXISTS idx_unifi_idempotency_lookup
  ON public.unifi_checkin_idempotency (company_id, client_mac, expires_at DESC);

-- Só um check-in em andamento por (empresa, MAC): o segundo pedido
-- simultâneo do portal cativo falha no insert e lê a linha existente.
CREATE UNIQUE INDEX IF NOT EXISTS idx_unifi_idempotency_inflight
  ON public.unifi_checkin_idempotency (company_id, client_mac)
  WHERE status = 'in_progress';

ALTER TABLE public.unifi_checkin_idempotency ENABLE ROW LEVEL SECURITY;
