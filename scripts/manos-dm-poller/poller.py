#!/usr/bin/env python3
"""ManosTech Caixa Extra — poller de DM (PR 2).

Lê os pedidos de Disconnect-Message da outbox `wifi_pix_dm_requests`
(Supabase) e dispara o DM para a RB via UDP 3799 pelo túnel WireGuard.

Por que outbox e não HTTP direto: a VPS não expõe HTTPS com
certificado válido e o app não alcança o túnel 10.77.0.0/24. O
Supabase já é o canal confiável entre os dois lados (TLS + auth), e
esta tabela é a trilha de auditoria dos disparos.

Dependências: só a biblioteca padrão do Python 3 (urllib, sqlite3,
hashlib, hmac, socket). NENHUM pip install, NENHUM radclient — o
pacote RADIUS é montado aqui mesmo (RFC 2865/2869/5176), para o
segredo nunca aparecer em argv de processo nem em log.

Fluxo por pedido:
  pending → claim (processing, com filtro status=pending para um só
  worker ganhar) → resolve o IP do túnel da RB → monta e envia o
  Disconnect-Request (User-Name + Calling-Station-Id + Framed-IP
  quando há) → ACK vira done; NAK 406/503 (sessão já morta) vira done
  (objetivo cumprido); timeout tenta de novo até 3 vezes; NAK com
  outra causa vira failed. O heartbeat do app cobre o resto
  (fallback_sent) quando o poller está fora.

Resolução do IP do túnel (nesta ordem):
  1. /etc/manos/dm-map.json (manual, identidade → IP);
  2. comentários dos [Peer] em /etc/wireguard/wg-manos.conf;
  3. busca tolerante no enrollments.db (qualquer coluna de texto com
     a identidade, qualquer valor 10.77.0.x na linha).

Segredos: SUPABASE_SERVICE_ROLE_KEY e o segredo RADIUS vivem em
/etc/manos/dm-poller.env (0600). Nunca vão para log, argv ou erro.
Uso: poller.py [--once] [--resolve MT-IDENTIDADE] [--selftest]
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import signal
import socket
import sqlite3
import struct
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

# ---------------------------------------------------------------------------
# Configuração (ambiente; o installer escreve /etc/manos/dm-poller.env)
# ---------------------------------------------------------------------------

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
RADIUS_SECRET = os.environ.get("RADIUS_SECRET", "")
RADIUS_SECRET_FILE = os.environ.get("RADIUS_SECRET_FILE", "/etc/manos/radius-secret")
POLL_INTERVAL_SECONDS = float(os.environ.get("POLL_INTERVAL_SECONDS", "5"))
DM_TIMEOUT_SECONDS = float(os.environ.get("DM_TIMEOUT_SECONDS", "5"))
DM_MAX_ATTEMPTS = int(os.environ.get("DM_MAX_ATTEMPTS", "3"))
DM_PORT = int(os.environ.get("DM_PORT", "3799"))
WG_CONFIG = os.environ.get("WG_CONFIG", "/etc/wireguard/wg-manos.conf")
ENROLLMENTS_DB = os.environ.get("ENROLLMENTS_DB", "/root/hermes-enroll/enrollments.db")
DM_MAP_FILE = os.environ.get("DM_MAP_FILE", "/etc/manos/dm-map.json")
TABLE = "wifi_pix_dm_requests"

USERNAME_RE = re.compile(r"^mt_[A-Za-z0-9_-]{1,64}$")
MAC_RE = re.compile(r"^([0-9A-F]{2}:){5}[0-9A-F]{2}$")
IDENTITY_RE = re.compile(r"^MT-[A-Z0-9-]{6,48}$")
TUNNEL_NET = ipaddress.ip_network("10.77.0.0/24")

STOP = False


def log(level: str, msg: str, **fields: object) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    extra = "".join(f" {k}={v}" for k, v in fields.items())
    print(f"{ts} [{level}] {msg}{extra}", flush=True)


def _on_signal(_signum: int, _frame: object) -> None:
    global STOP
    STOP = True


# ---------------------------------------------------------------------------
# Supabase (PostgREST, urllib)
# ---------------------------------------------------------------------------

def _sb_request(method: str, path: str, body: dict | None = None) -> object:
    url = f"{SUPABASE_URL}/rest/v1/{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("apikey", SUPABASE_SERVICE_ROLE_KEY)
    req.add_header("Authorization", "Bearer " + SUPABASE_SERVICE_ROLE_KEY)
    req.add_header("Content-Type", "application/json")
    req.add_header("Prefer", "return=representation")
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read() or b"[]")


def fetch_pending(limit: int = 10) -> list:
    rows = _sb_request(
        "GET",
        f"{TABLE}?select=*&status=eq.pending&order=requested_at.asc&limit={limit}",
    )
    return rows if isinstance(rows, list) else []


def claim_request(row: dict) -> dict | None:
    """Marca processing SÓ se ainda estiver pending (um worker ganha)."""
    updated = _sb_request(
        "PATCH",
        f"{TABLE}?id=eq.{row['id']}&status=eq.pending",
        {
            "status": "processing",
            "attempts": int(row.get("attempts") or 0) + 1,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        },
    )
    if isinstance(updated, list) and updated:
        return updated[0]
    return None


def finish_request(row: dict, status: str, **patch: object) -> None:
    body = {
        "status": status,
        "processed_at": datetime.now(timezone.utc).isoformat(),
        "updated_at": datetime.now(timezone.utc).isoformat(),
        **patch,
    }
    _sb_request("PATCH", f"{TABLE}?id=eq.{row['id']}", body)


# ---------------------------------------------------------------------------
# Resolução do IP do túnel da RB
# ---------------------------------------------------------------------------

def _valid_tunnel_ip(value: str | None) -> str | None:
    if not value:
        return None
    try:
        ip = ipaddress.ip_address(value.strip())
    except ValueError:
        return None
    return str(ip) if ip in TUNNEL_NET else None


def _resolve_from_map(identity: str) -> str | None:
    try:
        with open(DM_MAP_FILE, encoding="utf-8") as fh:
            mapping = json.load(fh)
    except (OSError, ValueError):
        return None
    if not isinstance(mapping, dict):
        return None
    return _valid_tunnel_ip(str(mapping.get(identity, "") or ""))


def _resolve_from_wg_config(identity: str) -> str | None:
    """Comentários dos [Peer] no wg-manos.conf + AllowedIPs da seção."""
    try:
        with open(WG_CONFIG, encoding="utf-8") as fh:
            text = fh.read()
    except OSError:
        return None
    current_comments: list[str] = []
    current_ip: str | None = None
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            current_comments.append(stripped.lstrip("#").strip())
            continue
        if stripped.startswith("["):
            current_comments = []
            current_ip = None
            continue
        if stripped.lower().startswith("allowedips"):
            _, _, value = stripped.partition("=")
            for candidate in value.split(","):
                ip = _valid_tunnel_ip(candidate.strip().split("/")[0])
                if ip:
                    current_ip = ip
            continue
        if current_ip and any(identity.lower() in c.lower() for c in current_comments):
            return current_ip
    return None


def _resolve_from_enrollments_db(identity: str) -> str | None:
    """Busca tolerante: qualquer tabela, qualquer coluna de texto com a
    identidade; qualquer valor 10.77.0.x na mesma linha. O esquema do
    enrollments.db é do Hermes e pode mudar — por isso nada fixo aqui."""
    if not os.path.exists(ENROLLMENTS_DB):
        return None
    try:
        conn = sqlite3.connect(f"file:{ENROLLMENTS_DB}?mode=ro", uri=True)
    except sqlite3.Error:
        return None
    try:
        tables = [
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        ]
        for table in tables:
            try:
                cols = [
                    r[1]
                    for r in conn.execute(f"PRAGMA table_info({table})")
                ]
            except sqlite3.Error:
                continue
            for col in cols:
                try:
                    rows = conn.execute(
                        f"SELECT * FROM {table} WHERE CAST({col} AS TEXT) LIKE ?",
                        (f"%{identity}%",),
                    ).fetchall()
                except sqlite3.Error:
                    continue
                for row in rows:
                    for value in row:
                        if value is None:
                            continue
                        text = value.decode("utf-8", "ignore") if isinstance(value, bytes) else str(value)
                        for candidate in re.findall(r"10\.77\.0\.\d{1,3}", text):
                            ip = _valid_tunnel_ip(candidate)
                            if ip:
                                return ip
    except sqlite3.Error:
        return None
    finally:
        conn.close()
    return None


def resolve_tunnel_ip(identity: str) -> tuple[str | None, str | None]:
    """Devolve (ip, fonte). Fonte: map | wg-config | enrollments-db."""
    for source, fn in (
        ("map", _resolve_from_map),
        ("wg-config", _resolve_from_wg_config),
        ("enrollments-db", _resolve_from_enrollments_db),
    ):
        ip = fn(identity)
        if ip:
            return ip, source
    return None, None


# ---------------------------------------------------------------------------
# RADIUS Disconnect-Request em Python puro (RFC 2865/2869/5176)
#
# Ordem de assinatura (igual ao radclient): atributos com o
# Message-Authenticator zerado → Request Authenticator =
# MD5(código|id|tamanho|16 zeros|atributos|segredo) → Message-Authenticator
# = HMAC-MD5(segredo, pacote com o RA real e o MA zerado). O receptor
# verifica na mesma ordem, por isso o pacote é aceito pela RB.
# ---------------------------------------------------------------------------

DM_REQUEST = 40
DM_ACK = 41
DM_NAK = 42
ATTR_USER_NAME = 1
ATTR_FRAMED_IP = 8
ATTR_CALLING_STATION_ID = 30
ATTR_MESSAGE_AUTHENTICATOR = 80
ATTR_ERROR_CAUSE = 101

# C2: NAK nunca é sucesso. 406/503 (sessão não encontrada) era tratado
# como done e escondia o Framed-IP errado; 501 (unsupported) idem.
# Todos viram retry e, esgotadas as tentativas, failed acionável —
# a reconciliação do cron pode reenfileirar (unique parcial).
SESSION_NOT_FOUND_CAUSES = {406, 501, 503}


def _attr(attr_type: int, value: bytes) -> bytes:
    return struct.pack("!BB", attr_type, len(value) + 2) + value


def build_disconnect_request(
    identifier: int, username: str, mac: str, framed_ip: str | None, secret: bytes
) -> bytes:
    # Ordem de assinatura (igual ao radclient / FreeRADIUS): primeiro o
    # Message-Authenticator, com o campo Authenticator zerado; só depois
    # o Request Authenticator, calculado sobre os atributos FINAIS (já
    # com o MA real). O receptor verifica na mesma ordem — inverter as
    # duas etapas gera "bad signature" e a RB descarta o DM em silêncio.
    attrs_zeroed = _attr(ATTR_USER_NAME, username.encode())
    attrs_zeroed += _attr(ATTR_CALLING_STATION_ID, mac.encode())
    if framed_ip:
        attrs_zeroed += _attr(ATTR_FRAMED_IP, socket.inet_aton(framed_ip))
    attrs_zeroed += _attr(ATTR_MESSAGE_AUTHENTICATOR, b"\x00" * 16)
    length = 20 + len(attrs_zeroed)
    header_zero = struct.pack("!BBH", DM_REQUEST, identifier, length) + b"\x00" * 16
    message_auth = hmac.new(secret, header_zero + attrs_zeroed, hashlib.md5).digest()
    attrs = attrs_zeroed[:-18] + _attr(ATTR_MESSAGE_AUTHENTICATOR, message_auth)
    request_auth = hashlib.md5(header_zero + attrs + secret).digest()
    return struct.pack("!BBH", DM_REQUEST, identifier, length) + request_auth + attrs


def parse_radius_response(packet: bytes, request_auth: bytes, secret: bytes) -> dict:
    if len(packet) < 20:
        raise ValueError("resposta curta demais")
    code, identifier, length = struct.unpack("!BBH", packet[:4])
    if len(packet) < length:
        raise ValueError("resposta truncada")
    authenticator = packet[4:20]
    attrs_raw = packet[20:length]
    expected = hashlib.md5(
        struct.pack("!BBH", code, identifier, length) + request_auth + attrs_raw + secret
    ).digest()
    if not hmac.compare_digest(expected, authenticator):
        raise ValueError("autenticador da resposta inválido (pacote falsificado?)")
    attrs: dict[int, bytes] = {}
    ordered: list[tuple[int, bytes]] = []
    pos = 0
    while pos + 2 <= len(attrs_raw):
        attr_type, attr_len = attrs_raw[pos], attrs_raw[pos + 1]
        if attr_len < 2 or pos + attr_len > len(attrs_raw):
            break
        value = attrs_raw[pos + 2 : pos + attr_len]
        attrs[attr_type] = value
        ordered.append((attr_type, value))
        pos += attr_len
    if ATTR_MESSAGE_AUTHENTICATOR in attrs:
        # O MA da RESPOSTA é verificado com o Request Authenticator no
        # campo Authenticator e o MA zerado. O respondedor (RB/FreeRADIUS)
        # calcula o MA com o campo ainda contendo o RA do pedido — o RA
        # da resposta só é calculado depois, sobre os atributos finais.
        # Zerar o campo aqui (como na construção do pedido) rejeita até
        # um ACK legítimo: foi o erro "Message-Authenticator da resposta
        # inválido" do teste ao vivo de 10/12.
        zeroed = b"".join(
            _attr(t, b"\x00" * 16 if t == ATTR_MESSAGE_AUTHENTICATOR else v)
            for t, v in ordered
        )
        expected_ma = hmac.new(
            secret,
            struct.pack("!BBH", code, identifier, length) + request_auth + zeroed,
            hashlib.md5,
        ).digest()
        if not hmac.compare_digest(expected_ma, attrs[ATTR_MESSAGE_AUTHENTICATOR]):
            raise ValueError("Message-Authenticator da resposta inválido")
    error_cause = None
    if ATTR_ERROR_CAUSE in attrs and len(attrs[ATTR_ERROR_CAUSE]) == 4:
        error_cause = struct.unpack("!I", attrs[ATTR_ERROR_CAUSE])[0]
    return {"code": code, "identifier": identifier, "error_cause": error_cause}


def send_disconnect(
    tunnel_ip: str, username: str, mac: str, framed_ip: str | None, secret: bytes
) -> dict:
    """Envia o DM (1 retry, como o radclient -t 5 -r 1 da bancada).
    Devolve {result, error_cause}: ack | nak_session_not_found | nak |
    timeout."""
    identifier = int.from_bytes(os.urandom(1), "big")
    packet = build_disconnect_request(identifier, username, mac, framed_ip, secret)
    request_auth = packet[4:20]
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(DM_TIMEOUT_SECONDS)
    try:
        last_error: Exception | None = None
        for _attempt in range(2):
            try:
                sock.sendto(packet, (tunnel_ip, DM_PORT))
                response, _addr = sock.recvfrom(4096)
            except socket.timeout as exc:
                last_error = exc
                continue
            parsed = parse_radius_response(response, request_auth, secret)
            if parsed["identifier"] != identifier:
                last_error = ValueError("identificador da resposta divergente")
                continue
            if parsed["code"] == DM_ACK:
                return {"result": "ack", "error_cause": None}
            if parsed["code"] == DM_NAK:
                cause = parsed["error_cause"]
                if cause in SESSION_NOT_FOUND_CAUSES:
                    return {"result": "nak_session_not_found", "error_cause": cause}
                return {"result": "nak", "error_cause": cause}
            last_error = ValueError(f"código inesperado {parsed['code']}")
        raise TimeoutError(f"sem resposta da RB em {DM_TIMEOUT_SECONDS}s") from last_error
    finally:
        sock.close()


# ---------------------------------------------------------------------------
# Ciclo do poller
# ---------------------------------------------------------------------------

def load_radius_secret() -> bytes:
    if RADIUS_SECRET:
        return RADIUS_SECRET.encode()
    try:
        with open(RADIUS_SECRET_FILE, encoding="utf-8") as fh:
            return fh.read().strip().encode()
    except OSError as exc:
        raise RuntimeError(f"segredo RADIUS não encontrado ({RADIUS_SECRET_FILE})") from exc


def validate_request(row: dict) -> str | None:
    """Devolve o motivo da rejeição, ou None quando o pedido é válido."""
    if not IDENTITY_RE.match(str(row.get("router_identity") or "")):
        return "router_identity inválido"
    if not USERNAME_RE.match(str(row.get("radius_username") or "")):
        return "radius_username inválido"
    if not MAC_RE.match(str(row.get("mac_address") or "")):
        return "mac_address inválido"
    framed_ip = row.get("framed_ip")
    if framed_ip:
        try:
            ipaddress.ip_address(str(framed_ip))
        except ValueError:
            return "framed_ip inválido"
    return None


def process_one(row: dict, secret: bytes) -> None:
    txid = row.get("txid")
    identity = str(row.get("router_identity") or "")
    invalid = validate_request(row)
    if invalid:
        log("WARN", "pedido inválido, descartado", txid=txid, reason=invalid)
        finish_request(row, "failed", last_error=invalid, dm_result="invalid")
        return

    tunnel_ip, source = resolve_tunnel_ip(identity)
    if not tunnel_ip:
        # A2: RB nova/renomeada sem mapa não é falha definitiva — retry
        # com backoff pelo ciclo do poller até o teto de tentativas.
        attempts = int(row.get("attempts") or 0)
        log("WARN", "IP do túnel não encontrado", txid=txid, identity=identity, attempts=attempts)
        if attempts < DM_MAX_ATTEMPTS:
            finish_request(row, "pending", last_error="tunnel_unknown", dm_result="tunnel_unknown")
        else:
            finish_request(row, "failed", last_error="tunnel_unknown", dm_result="tunnel_unknown")
        return

    # C2: nunca enviar Framed-IP gravado (era o IP HTTP do cliente).
    framed_ip = None
    try:
        outcome = send_disconnect(
            tunnel_ip,
            str(row["radius_username"]),
            str(row["mac_address"]),
            str(framed_ip) if framed_ip else None,
            secret,
        )
    except TimeoutError as exc:
        attempts = int(row.get("attempts") or 0)
        if attempts < DM_MAX_ATTEMPTS:
            log("WARN", "DM sem resposta, tenta de novo no próximo ciclo",
                txid=txid, identity=identity, attempts=attempts)
            finish_request(row, "pending", last_error="timeout")
        else:
            log("ERROR", "DM sem resposta após tentativas", txid=txid, identity=identity)
            finish_request(row, "failed", last_error="timeout", dm_result="timeout")
        return
    except Exception as exc:  # pacote malformado, rede fora, etc.
        log("ERROR", "falha ao enviar DM", txid=txid, identity=identity, error=str(exc))
        finish_request(row, "failed", last_error=str(exc)[:200], dm_result="error")
        return

    if outcome["result"] == "ack":
        log("INFO", "DM ACK — sessão de cortesia derrubada",
            txid=txid, identity=identity, tunnel_ip=tunnel_ip, source=source)
        finish_request(row, "done", dm_result="ack")
    elif outcome["result"] == "nak_session_not_found":
        attempts = int(row.get("attempts") or 0)
        log("WARN", "DM NAK sessão não encontrada — não é sucesso",
            txid=txid, identity=identity, error_cause=outcome["error_cause"], attempts=attempts)
        if attempts < DM_MAX_ATTEMPTS:
            finish_request(row, "pending", dm_result="nak_session_not_found",
                           error_cause=outcome["error_cause"],
                           last_error=f"nak {outcome['error_cause']}")
        else:
            finish_request(row, "failed", dm_result="nak_session_not_found",
                           error_cause=outcome["error_cause"],
                           last_error=f"nak {outcome['error_cause']}")
    else:
        log("WARN", "DM NAK", txid=txid, identity=identity,
            error_cause=outcome["error_cause"])
        finish_request(row, "failed", dm_result="nak",
                       error_cause=outcome["error_cause"],
                       last_error=f"nak {outcome['error_cause']}")


def reclaim_stuck_processing() -> None:
    """A2: pedido preso em processing (poller morreu no meio) volta a
    pending após o lease de 5 min."""
    from datetime import timedelta
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    _sb_request(
        "PATCH",
        f"{TABLE}?status=eq.processing&updated_at=lt.{cutoff}",
        {"status": "pending", "last_error": "processing_lease_expired",
         "updated_at": datetime.now(timezone.utc).isoformat()},
    )


def run_once(secret: bytes) -> None:
    try:
        reclaim_stuck_processing()
    except Exception as exc:
        log("WARN", "falha ao reclamar processing preso", error=str(exc)[:200])
    try:
        pending = fetch_pending()
    except Exception as exc:
        log("ERROR", "falha ao ler a outbox", error=str(exc)[:200])
        return
    for row in pending:
        if STOP:
            break
        claimed = None
        try:
            claimed = claim_request(row)
        except Exception as exc:
            log("ERROR", "falha ao reservar pedido", txid=row.get("txid"), error=str(exc)[:200])
            continue
        if not claimed:
            continue  # outro worker ganhou
        try:
            process_one(claimed, secret)
        except Exception as exc:
            log("ERROR", "falha ao processar pedido", txid=row.get("txid"), error=str(exc)[:200])
            try:
                finish_request(claimed, "failed", last_error=str(exc)[:200], dm_result="error")
            except Exception:
                pass


def selftest() -> int:
    """Verifica a construção do pacote sem rede: assina como emissor e
    confere como receptor (RA + MA), e confere um ACK falso."""
    secret = b"segredo-teste"
    packet = build_disconnect_request(7, "mt_teste123", "AA:BB:CC:DD:EE:FF", "192.168.88.242", secret)
    code, ident, length = struct.unpack("!BBH", packet[:4])
    assert (code, ident, length) == (40, 7, len(packet)), "cabeçalho"
    request_auth = packet[4:20]
    attrs = packet[20:]
    expected_ra = hashlib.md5(
        struct.pack("!BBH", 40, 7, length) + b"\x00" * 16 + attrs + secret
    ).digest()
    assert hmac.compare_digest(expected_ra, request_auth), "Request Authenticator"
    # O MA é verificado com o Authenticator zerado e o MA zerado (a
    # mesma ordem da construção); o RA é verificado sobre os atributos
    # finais, já com o MA real.
    zeroed = attrs[:-18] + _attr(ATTR_MESSAGE_AUTHENTICATOR, b"\x00" * 16)
    expected_ma = hmac.new(
        secret, packet[:4] + b"\x00" * 16 + zeroed, hashlib.md5
    ).digest()
    assert hmac.compare_digest(expected_ma, attrs[-16:]), "Message-Authenticator"
    # ACK falso construído como um respondedor real (MA com o RA do pedido
    # no campo Authenticator, depois o Response Authenticator sobre os
    # atributos finais) tem que passar; com o RA errado, falhar. Um ACK
    # com o MA calculado sobre o campo zerado (o bug do teste ao vivo de
    # 10/12) tem que falhar.
    ack_attrs_zeroed = _attr(ATTR_MESSAGE_AUTHENTICATOR, b"\x00" * 16)
    ack_len = 20 + len(ack_attrs_zeroed)
    ack_ma = hmac.new(
        secret,
        struct.pack("!BBH", 41, 7, ack_len) + request_auth + ack_attrs_zeroed,
        hashlib.md5,
    ).digest()
    ack_attrs = _attr(ATTR_MESSAGE_AUTHENTICATOR, ack_ma)
    ack_auth = hashlib.md5(
        struct.pack("!BBH", 41, 7, ack_len) + request_auth + ack_attrs + secret
    ).digest()
    ack = (
        struct.pack("!BBH", 41, 7, ack_len)
        + ack_auth
        + _attr(ATTR_MESSAGE_AUTHENTICATOR, ack_ma)
    )
    parsed = parse_radius_response(ack, request_auth, secret)
    assert parsed["code"] == 41 and parsed["identifier"] == 7, "ACK"
    bad_ack = ack[:4] + b"\x00" * 16 + ack[20:]
    try:
        parse_radius_response(bad_ack, request_auth, secret)
    except ValueError:
        pass
    else:
        raise AssertionError("ACK falsificado deveria falhar")
    bad_ma_attrs = _attr(
        ATTR_MESSAGE_AUTHENTICATOR,
        hmac.new(
            secret,
            struct.pack("!BBH", 41, 7, ack_len) + b"\x00" * 16 + ack_attrs_zeroed,
            hashlib.md5,
        ).digest(),
    )
    bad_ma_auth = hashlib.md5(
        struct.pack("!BBH", 41, 7, ack_len) + request_auth + bad_ma_attrs + secret
    ).digest()
    bad_ma_ack = (
        struct.pack("!BBH", 41, 7, ack_len) + bad_ma_auth + bad_ma_attrs
    )
    try:
        parse_radius_response(bad_ma_ack, request_auth, secret)
    except ValueError:
        pass
    else:
        raise AssertionError("ACK com MA sobre campo zerado deveria falhar")
    print("selftest OK: pacote DM (RA + MA) e verificação de ACK conferidos")
    return 0


def main(argv: list[str]) -> int:
    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)

    if "--selftest" in argv:
        return selftest()

    if "--resolve" in argv:
        idx = argv.index("--resolve")
        identity = argv[idx + 1] if idx + 1 < len(argv) else ""
        if not identity:
            print("uso: poller.py --resolve MT-IDENTIDADE", file=sys.stderr)
            return 2
        ip, source = resolve_tunnel_ip(identity)
        if ip:
            print(f"{identity} -> {ip} (fonte: {source})")
            return 0
        print(f"{identity}: IP do túnel NÃO encontrado", file=sys.stderr)
        return 1

    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        print("SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são obrigatórios", file=sys.stderr)
        return 2
    try:
        secret = load_radius_secret()
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    if len(secret) < 8:
        print("segredo RADIUS curto demais", file=sys.stderr)
        return 2

    once = "--once" in argv
    log("INFO", "poller de DM iniciado",
        interval_s=POLL_INTERVAL_SECONDS, max_attempts=DM_MAX_ATTEMPTS)
    while not STOP:
        run_once(secret)
        if once or STOP:
            break
        for _ in range(int(POLL_INTERVAL_SECONDS * 10)):
            if STOP:
                break
            time.sleep(0.1)
    log("INFO", "poller de DM parado")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
