/**
 * Cliente HTTP do UniFi Controller (Fase 1 do adapter UniFi).
 *
 * Server-side only: fala com o controller do cliente (ou do provedor) pela
 * API interna da interface web do UniFi — NÃO é a API oficial/versionada
 * (api.ui.com não tem comandos de hotspot). Os caminhos mudam entre:
 *
 *   - controller legado:  POST /api/login + /api/s/{site}/...
 *   - UniFi OS (UDM):     POST /api/auth/login + /proxy/network/api/s/{site}/...
 *
 * A detecção é automática: o login tenta o caminho da flag `is_unifi_os`
 * salva; se o controller responder 404, inverte a flag, retenta 1 vez e
 * salva a flag corrigida no banco (fail-open: se o update falhar, o login
 * continua valendo para esta chamada).
 *
 * Transporte: o `fetch` global do Node não aceita `rejectUnauthorized` por
 * chamada — e controller próprio quase sempre tem certificado autoassinado.
 * Por isso o transporte padrão usa `node:http(s)` direto (mesmo padrão do
 * `hermes-series.functions.ts`), com `rejectUnauthorized: false` SÓ quando
 * `allow_self_signed` está ligado para aquele controller. O transporte é
 * injetável (`createUnifiClient(transport)`) para os testes mockarem o
 * controller sem rede.
 *
 * Sessão: cookie de login em cache em memória por controller + tipo de
 * credencial (TTL 15 min). Em 401/403 a sessão é invalidada, reloga 1 vez
 * e repete a chamada. Todas as chamadas têm timeout de 5000ms.
 *
 * Credenciais: quem chama passa usuário/senha já decifrados (AES-256-GCM,
 * `decryptSecret`); este módulo nunca lê o banco, exceto para persistir a
 * flag `is_unifi_os` corrigida.
 */
import http from "node:http";
import https from "node:https";

export const UNIFI_REQUEST_TIMEOUT_MS = 5000;
const SESSION_TTL_MS = 15 * 60 * 1000;
const ONLINE_GUESTS_CACHE_MS = 45 * 1000;

export type UnifiControllerTarget = {
  id: string;
  baseUrl: string;
  isUnifiOs: boolean;
  allowSelfSigned: boolean;
};

export type UnifiCredentials = {
  username: string;
  password: string;
};

export type UnifiErrorKind = "unreachable" | "auth_error" | "not_found" | "api_error";

export class UnifiControllerError extends Error {
  readonly kind: UnifiErrorKind;
  readonly status: number | null;

  constructor(kind: UnifiErrorKind, message: string, status: number | null = null) {
    super(message);
    this.name = "UnifiControllerError";
    this.kind = kind;
    this.status = status;
  }
}

export type UnifiTransportResponse = {
  status: number;
  /** Headers em minúsculo; set-cookie pode vir como array. */
  headers: Record<string, string | string[] | undefined>;
  text: string;
};

export type UnifiTransport = (
  method: string,
  url: string,
  opts: {
    headers: Record<string, string>;
    body?: string | undefined;
    rejectUnauthorized: boolean;
    timeoutMs: number;
  },
) => Promise<UnifiTransportResponse>;

function nodeHttpTransport(
  method: string,
  urlString: string,
  opts: {
    headers: Record<string, string>;
    body?: string | undefined;
    rejectUnauthorized: boolean;
    timeoutMs: number;
  },
): Promise<UnifiTransportResponse> {
  const url = new URL(urlString);
  const lib = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method,
        headers: opts.headers,
        rejectUnauthorized: opts.rejectUnauthorized,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk) => parts.push(chunk as Buffer));
        res.on("end", () => {
          const headers: Record<string, string | string[] | undefined> = {};
          for (const [key, value] of Object.entries(res.headers)) {
            headers[key.toLowerCase()] = value;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            text: Buffer.concat(parts).toString("utf-8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout após 5s aguardando o controller")));
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

type Session = {
  cookie: string;
  csrfToken: string | null;
  isUnifiOs: boolean;
  expiresAt: number;
};

type OnlineGuestsCacheEntry = {
  at: number;
  guests: UnifiOnlineGuest[];
};

export type UnifiOnlineGuest = {
  mac: string;
  ip: string | null;
  hostname: string | null;
  name: string | null;
  uptimeSeconds: number | null;
};

export type UnifiAuthorizeInput = {
  mac: string;
  /** Minutos de acesso liberado. */
  minutes: number;
  /** Limite de upload em kbps (omitido = sem limite). */
  upKbps?: number | undefined;
  /** Limite de download em kbps (omitido = sem limite). */
  downKbps?: number | undefined;
};

export type UnifiControllerInfo = {
  version: string | null;
  isUnifiOs: boolean;
};

function apiPrefix(isUnifiOs: boolean): string {
  return isUnifiOs ? "/proxy/network/api" : "/api";
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function cookieFromSetCookie(headers: Record<string, string | string[] | undefined>): string {
  const raw = headers["set-cookie"];
  if (!raw) return "";
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((entry) => entry.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

function csrfFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers["x-csrf-token"];
  if (!raw) return null;
  return Array.isArray(raw) ? (raw[0] ?? null) : raw;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createUnifiClient(transport: UnifiTransport = nodeHttpTransport) {
  const sessions = new Map<string, Session>();
  const onlineGuestsCache = new Map<string, OnlineGuestsCacheEntry>();

  function sessionKey(controllerId: string, credType: "op" | "prov"): string {
    return `${controllerId}:${credType}`;
  }

  async function persistDetectedOs(
    controllerId: string,
    isUnifiOs: boolean,
  ): Promise<void> {
    try {
      const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
      await (supabaseAdmin as any)
        .from("unifi_controllers")
        .update({ is_unifi_os: isUnifiOs, updated_at: new Date().toISOString() })
        .eq("id", controllerId);
    } catch (error) {
      // Fail-open: a detecção vale para esta chamada mesmo sem persistir.
      console.error("[unifi] Não foi possível salvar is_unifi_os detectado:", error);
    }
  }

  function toUnifiError(error: unknown, context: string): UnifiControllerError {
    if (error instanceof UnifiControllerError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new UnifiControllerError(
      "unreachable",
      `${context}: não foi possível falar com o controller (${message}). Verifique se o controller está no ar e acessível.`,
    );
  }

  async function loginOnce(
    target: UnifiControllerTarget,
    creds: UnifiCredentials,
    isUnifiOs: boolean,
  ): Promise<{ cookie: string; csrfToken: string | null; status: number }> {
    const loginPath = isUnifiOs ? "/api/auth/login" : "/api/login";
    const url = new URL(loginPath, target.baseUrl).toString();
    const body = isUnifiOs
      ? JSON.stringify({ username: creds.username, password: creds.password, remember: false })
      : JSON.stringify({ username: creds.username, password: creds.password });
    const res = await transport("POST", url, {
      headers: { "content-type": "application/json" },
      body,
      rejectUnauthorized: !target.allowSelfSigned,
      timeoutMs: UNIFI_REQUEST_TIMEOUT_MS,
    });
    return {
      cookie: cookieFromSetCookie(res.headers),
      csrfToken: csrfFromHeaders(res.headers),
      status: res.status,
    };
  }

  /**
   * Faz login e devolve a sessão (com cache). Se o caminho de login der
   * 404, o controller é do outro tipo: inverte, retenta 1 vez e persiste.
   */
  async function login(
    target: UnifiControllerTarget,
    creds: UnifiCredentials,
    credType: "op" | "prov",
  ): Promise<Session> {
    const key = sessionKey(target.id, credType);
    const cached = sessions.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached;

    let isUnifiOs = target.isUnifiOs;
    let attempt: { cookie: string; csrfToken: string | null; status: number };
    try {
      attempt = await loginOnce(target, creds, isUnifiOs);
    } catch (error) {
      throw toUnifiError(error, "Login no controller UniFi");
    }
    if (attempt.status === 404) {
      isUnifiOs = !isUnifiOs;
      try {
        attempt = await loginOnce(target, creds, isUnifiOs);
      } catch (error) {
        throw toUnifiError(error, "Login no controller UniFi");
      }
      if (attempt.status !== 404) {
        // O controller é do outro tipo: salva para as próximas chamadas.
        void persistDetectedOs(target.id, isUnifiOs);
      }
    }
    if (attempt.status === 401 || attempt.status === 403) {
      throw new UnifiControllerError(
        "auth_error",
        "O controller recusou o usuário/senha (manostech-op). Confira a credencial cadastrada no painel.",
        attempt.status,
      );
    }
    if (attempt.status === 404) {
      throw new UnifiControllerError(
        "not_found",
        "O controller não respondeu no endereço de login esperado. Confira a URL cadastrada.",
        404,
      );
    }
    if (attempt.status < 200 || attempt.status >= 300 || !attempt.cookie) {
      throw new UnifiControllerError(
        "api_error",
        `O controller respondeu com erro no login (HTTP ${attempt.status}).`,
        attempt.status,
      );
    }
    const session: Session = {
      cookie: attempt.cookie,
      csrfToken: attempt.csrfToken,
      isUnifiOs,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    sessions.set(key, session);
    return session;
  }

  function invalidateSession(controllerId: string, credType: "op" | "prov"): void {
    sessions.delete(sessionKey(controllerId, credType));
  }

  async function apiCall(
    target: UnifiControllerTarget,
    creds: UnifiCredentials,
    credType: "op" | "prov",
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | null,
  ): Promise<unknown> {
    return rawApiCall(target, creds, credType, method, path, body);
  }

  /**
   * Chamada com o caminho completo após o prefixo da API (ex.:
   * `/self/sites` ou `/s/{site}/cmd/stamgr`). É o que `apiCall` usa por
   * baixo; o provisionamento usa direto para os caminhos que não seguem
   * o padrão `/s/{site}/...` (criar site, listar sites).
   */
  async function rawApiCall(
    target: UnifiControllerTarget,
    creds: UnifiCredentials,
    credType: "op" | "prov",
    method: "GET" | "POST",
    path: string,
    body: Record<string, unknown> | null,
  ): Promise<unknown> {
    const doCall = async (session: Session): Promise<UnifiTransportResponse> => {
      const url = new URL(`${apiPrefix(session.isUnifiOs)}${path}`, target.baseUrl).toString();
      const headers: Record<string, string> = {
        cookie: session.cookie,
        "content-type": "application/json",
      };
      if (session.csrfToken) headers["x-csrf-token"] = session.csrfToken;
      try {
        return await transport(method, url, {
          headers,
          body: body ? JSON.stringify(body) : undefined,
          rejectUnauthorized: !target.allowSelfSigned,
          timeoutMs: UNIFI_REQUEST_TIMEOUT_MS,
        });
      } catch (error) {
        throw toUnifiError(error, `Chamada ao controller UniFi (${method} ${path})`);
      }
    };

    let session = await login(target, creds, credType);
    let res = await doCall(session);
    if (res.status === 401 || res.status === 403) {
      // Sessão expirou no controller: reloga 1 vez e repete.
      invalidateSession(target.id, credType);
      session = await login(target, creds, credType);
      res = await doCall(session);
    }
    if (res.status === 404) {
      throw new UnifiControllerError(
        "not_found",
        `O controller não encontrou este recurso (${path}). Pode ser um site que não existe mais no controller.`,
        404,
      );
    }
    if (res.status < 200 || res.status >= 300) {
      throw new UnifiControllerError(
        "api_error",
        `O controller respondeu com erro (HTTP ${res.status}) em ${method} ${path}.`,
        res.status,
      );
    }
    const parsed = parseJson(res.text);
    if (isRecord(parsed) && parsed["meta"] && isRecord(parsed["meta"])) {
      const meta = parsed["meta"] as Record<string, unknown>;
      if (meta["rc"] === "error") {
        throw new UnifiControllerError(
          "api_error",
          `O controller recusou a chamada (${method} ${path}): ${String(meta["msg"] ?? "erro sem detalhe")}.`,
        );
      }
    }
    return parsed;
  }

  function dataList(payload: unknown): Record<string, unknown>[] {
    if (isRecord(payload) && Array.isArray(payload["data"])) {
      return (payload["data"] as unknown[]).filter(isRecord);
    }
    return [];
  }

  return {
    /** Login explícito (usado pelo "Testar Conexão"). */
    login,

    /** Chamada com caminho completo após o prefixo (provisionamento). */
    rawApiCall,

    /**
     * Sites do controller (`GET /api/self/sites`). Cada site traz `name`
     * (identificador usado nas URLs) e `desc` (descrição).
     */
    async listSites(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      credType: "op" | "prov" = "prov",
    ): Promise<{ name: string; desc: string | null }[]> {
      const payload = await rawApiCall(target, creds, credType, "GET", "/self/sites", null);
      return dataList(payload)
        .map((row) => ({
          name: typeof row["name"] === "string" ? row["name"] : "",
          desc: typeof row["desc"] === "string" ? row["desc"] : null,
        }))
        .filter((site) => site.name !== "");
    },

    /**
     * Cria um site no controller (`cmd: 'add-site'` no site `default`).
     * O controller gera o identificador do site a partir da descrição;
     * quem chama resolve o `name` real com `listSites` depois.
     */
    async createSite(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      desc: string,
    ): Promise<void> {
      await rawApiCall(target, creds, "prov", "POST", "/s/default/cmd/sitemgr", {
        cmd: "add-site",
        desc,
      });
    },

    async authorizeGuest(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      siteName: string,
      input: UnifiAuthorizeInput,
    ): Promise<void> {
      const body: Record<string, unknown> = {
        cmd: "authorize-guest",
        mac: input.mac,
        minutes: input.minutes,
      };
      if (input.upKbps != null) body["up"] = input.upKbps;
      if (input.downKbps != null) body["down"] = input.downKbps;
      await apiCall(target, creds, "op", "POST", `/s/${siteName}/cmd/stamgr`, body);
    },

    async unauthorizeGuest(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      siteName: string,
      mac: string,
    ): Promise<void> {
      await apiCall(target, creds, "op", "POST", `/s/${siteName}/cmd/stamgr`, {
        cmd: "unauthorize-guest",
        mac,
      });
    },

    /**
     * Quem está online no site (só convidados), com cache de 45s por site.
     * Não é RADIUS accounting contínuo: é uma consulta sob demanda.
     */
    async getOnlineGuests(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      siteName: string,
    ): Promise<UnifiOnlineGuest[]> {
      const cacheKey = `${target.id}:${siteName}`;
      const cached = onlineGuestsCache.get(cacheKey);
      if (cached && Date.now() - cached.at < ONLINE_GUESTS_CACHE_MS) return cached.guests;
      const payload = await apiCall(target, creds, "op", "GET", `/s/${siteName}/stat/sta`, null);
      const guests = dataList(payload)
        .filter((row) => row["is_guest"] === true)
        .map((row) => ({
          mac: String(row["mac"] ?? ""),
          ip: typeof row["ip"] === "string" ? row["ip"] : null,
          hostname: typeof row["hostname"] === "string" ? row["hostname"] : null,
          name: typeof row["name"] === "string" ? row["name"] : null,
          uptimeSeconds: typeof row["uptime"] === "number" ? row["uptime"] : null,
        }))
        .filter((guest) => guest.mac !== "");
      onlineGuestsCache.set(cacheKey, { at: Date.now(), guests });
      return guests;
    },

    /**
     * Adota um AP que está como "Pending Adoption" (state 2) no site.
     * Se o AP não estiver pendente (já adotado em outro lugar ou
     * desconhecido), não faz nada e explica o motivo — o técnico resolve
     * com reset/forget pelo guia.
     */
    async adoptPendingDevice(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
      siteName: string,
      mac: string,
    ): Promise<{ adopted: boolean; reason: string }> {
      const normalized = mac.toUpperCase();
      const payload = await apiCall(target, creds, "op", "GET", `/s/${siteName}/stat/device`, null);
      const device = dataList(payload).find(
        (row) => String(row["mac"] ?? "").toUpperCase() === normalized,
      );
      if (!device) return { adopted: false, reason: "not_found" };
      if (device["state"] !== 2) return { adopted: false, reason: "not_pending" };
      await apiCall(target, creds, "op", "POST", `/s/${siteName}/cmd/devmgr`, {
        cmd: "adopt",
        mac: normalized,
      });
      onlineGuestsCache.delete(`${target.id}:${siteName}`);
      return { adopted: true, reason: "adopted" };
    },

    /**
     * Login + leitura da versão do controller (site `default`, que todo
     * controller tem). Usado pelo botão "Testar Conexão".
     */
    async getControllerInfo(
      target: UnifiControllerTarget,
      creds: UnifiCredentials,
    ): Promise<UnifiControllerInfo> {
      const session = await login(target, creds, "op");
      const payload = await apiCall(target, creds, "op", "GET", "/s/default/stat/sysinfo", null);
      const rows = dataList(payload);
      const version = rows.length > 0 && typeof rows[0]?.["version"] === "string"
        ? (rows[0]["version"] as string)
        : null;
      return { version, isUnifiOs: session.isUnifiOs };
    },
  };
}

export type UnifiClient = ReturnType<typeof createUnifiClient>;

/** Cliente padrão (transporte real node:http(s)). */
export const unifiClient = createUnifiClient();
