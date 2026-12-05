-- Caixa Extra v1 — Entrega 2: EFI Bank (adapter com mTLS).
--
-- Novas colunas em `branch_pix_configs` para as credenciais EFI. Tudo que
-- é segredo vai cifrado com `encryptSecret()` (`enc:v1:`, AES-256-GCM) —
-- nunca em claro no banco, em log ou em resposta de API:
--   efi_client_id_encrypted         client_id da aplicação Efí
--   efi_client_secret_encrypted     client_secret da aplicação Efí
--   certificate_encrypted           certificado .p12 em base64 (ou PEM)
--   certificate_password_encrypted  senha do certificado (pode ser vazia:
--                                   o .p12 gerado na conta Efí normalmente
--                                   não tem senha)
--   certificate_expires_at          validade do certificado (para o aviso
--                                   de 30 dias no painel)
--   efi_sandbox                     true = homologação
--                                   (pix-h.api.efipay.com.br);
--                                   false = produção (pix.api.efipay.com.br)
--
-- O token OAuth2 da EFI dura 1 h e é obtido a cada operação pelo adapter:
-- por isso NÃO há coluna de token EFI — `access_token_encrypted` fica
-- NULL quando o provedor é `efi`.
--
-- NÃO aplicar em produção nesta PR: o arquivo vai junto para revisão e a
-- aplicação é feita no momento do merge, como nas PRs anteriores.

alter table public.branch_pix_configs
  add column if not exists efi_client_id_encrypted text,
  add column if not exists efi_client_secret_encrypted text,
  add column if not exists certificate_encrypted text,
  add column if not exists certificate_password_encrypted text,
  add column if not exists certificate_expires_at timestamptz,
  add column if not exists efi_sandbox boolean not null default false;

comment on column public.branch_pix_configs.efi_client_id_encrypted is
  'EFI Bank: client_id da aplicação Efí, cifrado com enc:v1:.';
comment on column public.branch_pix_configs.efi_client_secret_encrypted is
  'EFI Bank: client_secret da aplicação Efí, cifrado com enc:v1:.';
comment on column public.branch_pix_configs.certificate_encrypted is
  'EFI Bank: certificado .p12 em base64 (ou PEM), cifrado com enc:v1:.';
comment on column public.branch_pix_configs.certificate_password_encrypted is
  'EFI Bank: senha do certificado, cifrada com enc:v1: (vazia quando o .p12 não tem senha).';
comment on column public.branch_pix_configs.certificate_expires_at is
  'EFI Bank: validade (notAfter) do certificado, para o aviso de 30 dias no painel.';
comment on column public.branch_pix_configs.efi_sandbox is
  'EFI Bank: true = homologação (pix-h.api.efipay.com.br), false = produção (pix.api.efipay.com.br).';
