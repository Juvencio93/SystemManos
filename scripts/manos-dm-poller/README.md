# Poller de DM — Caixa Extra PR 2

Quando um cliente paga o Wi-Fi, o app grava um pedido de
Disconnect-Message na outbox `wifi_pix_dm_requests` (Supabase). Este
serviço roda na VPS, lê os pedidos pendentes a cada 5 s, resolve o IP
do túnel WireGuard da RB e dispara o DM via UDP 3799 — a sessão de
cortesia morre e a RB re-autentica já no plano pago, sem o cliente
tocar em nada. O motor da volta é o portal (o DM só derruba a
cortesia); sem o DM, a virada aconteceria do mesmo jeito quando a
cortesia expirasse (3 min) — o DM só torna a troca silenciosa e
imediata.

## Instalação (na VPS, como root, APÓS o merge da PR 2)

```bash
curl -fsSL https://raw.githubusercontent.com/Juvencio93/SystemManos/main/scripts/manos-dm-poller/install.sh | sudo bash
```

O instalador baixa `poller.py` + o unit do systemd, cria
`/etc/manos/dm-poller.env` (0600) com a URL e a chave `service_role`
do Supabase (coladas na hora, nunca no chat) e o segredo RADIUS
(extraído do `clients.conf`; se não achar, ele pede), habilita o
serviço e testa a resolução do túnel da RB de bancada
(`MT-BOTECOBARAO`). Para outra RB, passe a identidade:
`... | sudo bash -s -- MT-OUTRA-RB`.

Nada de `pip install` nem `radclient`: o poller usa só a biblioteca
padrão do Python 3 e monta o pacote RADIUS aqui mesmo (RFC
2865/2869/5176) — o segredo nunca aparece em argv de processo nem
em log. O `--selftest` prova a construção do pacote sem rede.

## Configuração (`/etc/manos/dm-poller.env`, 0600)

| Variável | Obrigatório | Padrão |
| --- | --- | --- |
| `SUPABASE_URL` | sim | — |
| `SUPABASE_SERVICE_ROLE_KEY` | sim | — |
| `RADIUS_SECRET_FILE` | sim (escrito pelo instalador) | `/etc/manos/radius-secret` |
| `RADIUS_SECRET` | não (só se não houver arquivo) | — |
| `POLL_INTERVAL_SECONDS` | não | `5` |
| `DM_TIMEOUT_SECONDS` | não | `5` |
| `DM_MAX_ATTEMPTS` | não | `3` |
| `DM_PORT` | não | `3799` |
| `WG_CONFIG` | não | `/etc/wireguard/wg-manos.conf` |
| `ENROLLMENTS_DB` | não | `/root/hermes-enroll/enrollments.db` |
| `DM_MAP_FILE` | não | `/etc/manos/dm-map.json` |

## Como o poller acha o IP do túnel da RB

Nesta ordem: (1) `/etc/manos/dm-map.json` — mapa manual
`{"MT-BOTECOBARAO": "10.77.0.5"}`; (2) comentários dos `[Peer]` no
`wg-manos.conf` + `AllowedIPs` da seção; (3) busca tolerante no
`enrollments.db` (qualquer coluna de texto com a identidade, qualquer
valor `10.77.0.x` na mesma linha — o esquema é do Hermes e pode
mudar). Teste sem enviar nada:

```bash
python3 /opt/manos/dm-poller/poller.py --resolve MT-BOTECOBARAO
```

## Testes e operação

```bash
systemctl status manos-dm-poller.service
journalctl -u manos-dm-poller.service -f
python3 /opt/manos/dm-poller/poller.py --once      # uma passada manual
python3 /opt/manos/dm-poller/poller.py --selftest  # pacote RADIUS, sem rede
```

Resultados na tabela `wifi_pix_dm_requests` (`dm_result`):
`ack` (derrubou), `nak_session_not_found` (a sessão já tinha
morrido — objetivo cumprido), `nak` (outra causa, ver
`error_cause`), `timeout` (RB inalcançável — tenta 3 vezes),
`tunnel_unknown` (sem IP do túnel), `invalid` (pedido malformado).

## Solução de problemas

- **Pedidos ficam em `pending`**: o serviço está no ar?
  `systemctl status` + `journalctl`. Erro de leitura da outbox =
  URL/chave do Supabase erradas no `.env`.
- **`tunnel_unknown`**: o poller não resolveu a RB. Rode o
  `--resolve` e, se falhar, complete o `/etc/manos/dm-map.json`
  com a identidade e o IP do túnel (veja no `wg show wg-manos
  allowed-ips`).
- **`timeout` sempre**: o túnel da RB está vivo? (`wg show`
  mostra o peer com handshake recente?) A entrada `/radius`
  `10.77.0.1` existe na RB e o `incoming accept=yes` está ligado?
  (kit da PR 1).
- **NAK 406/501/503 sempre**: a sessão já morreu antes do DM
  chegar — normal quando a baixa demorou (cron) e a cortesia já
  expirou. Não é erro.
- **Segredo errado**: o DM é descartado em silêncio pela RB
  ("No reply" / timeout). Confira o segredo no `clients.conf`
  contra o da entrada `/radius 10.77.0.1` na RB — os dois têm que
  ser o mesmo.

## Segurança

- A chave `service_role` e o segredo RADIUS vivem em arquivos 0600
  e nunca vão para log, argv ou erro. O poller só lê pedidos da
  outbox e só escreve o resultado deles.
- O segredo usado no DM é o do cliente global `mikrotik_manos`.
  Quando o M21 (segredo RADIUS por RB) existir, o poller precisará
  resolver o segredo por RB — hoje não há de onde tirar um segredo
  por RB no servidor.

## Desinstalação

```bash
systemctl disable --now manos-dm-poller.service
rm /etc/systemd/system/manos-dm-poller.service /opt/manos/dm-poller/poller.py
systemctl daemon-reload
# Os arquivos /etc/manos/dm-poller.env e /etc/manos/radius-secret
# guardam segredos: apague se não for reinstalar.
```
