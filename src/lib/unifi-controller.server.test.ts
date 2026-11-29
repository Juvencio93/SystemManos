import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createUnifiClient,
  UnifiControllerError,
  type UnifiTransport,
  type UnifiTransportResponse,
} from "./unifi-controller.server";

// O flip de UniFi OS persiste a flag no banco (fail-open). O teste usa um
// fake do client Supabase para não tocar na rede.
const persistUpdates: unknown[] = [];
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: () => ({
      update: (row: unknown) => ({
        eq: async () => {
          persistUpdates.push(row);
          return { error: null };
        },
      }),
    }),
  },
}));

type Call = { method: string; url: string; body: string | undefined };

function jsonResponse(status: number, body: unknown, headers: Record<string, string | string[]> = {}) {
  return {
    status,
    headers,
    text: JSON.stringify(body),
  } satisfies UnifiTransportResponse;
}

const OK_META = { meta: { rc: "ok" } };

function makeTransport(
  handler: (call: Call) => UnifiTransportResponse | null,
): { transport: UnifiTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: UnifiTransport = async (method, url, opts) => {
    const call = { method, url, body: opts.body };
    calls.push(call);
    return handler(call) ?? jsonResponse(404, { meta: { rc: "error", msg: "not found" } });
  };
  return { transport, calls };
}

const TARGET = {
  id: "ctrl-1",
  baseUrl: "https://unifi.exemplo.com:8443",
  isUnifiOs: false,
  allowSelfSigned: true,
};
const CREDS = { username: "manostech-op", password: "segredo" };
const LOGIN_COOKIE = { "set-cookie": ["unifises=abc123; Path=/; HttpOnly"] };

function legacyLoginOk(call: Call): UnifiTransportResponse | null {
  if (call.url.endsWith("/api/login")) {
    return jsonResponse(200, OK_META, LOGIN_COOKIE);
  }
  return null;
}

beforeEach(() => {
  persistUpdates.length = 0;
});

describe("authorizeGuest", () => {
  it("faz login legado e chama authorize-guest com mac/minutos/limites", async () => {
    const { transport, calls } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/api/s/loja/cmd/stamgr")) {
        return jsonResponse(200, { ...OK_META, data: [] });
      }
      return null;
    });
    const client = createUnifiClient(transport);
    await client.authorizeGuest(TARGET, CREDS, "loja", {
      mac: "AA:BB:CC:11:22:33",
      minutes: 60,
      upKbps: 1024,
      downKbps: 2048,
    });
    const loginCall = calls.find((call) => call.url.endsWith("/api/login"));
    expect(loginCall?.method).toBe("POST");
    expect(JSON.parse(loginCall?.body ?? "{}")).toEqual({
      username: "manostech-op",
      password: "segredo",
    });
    const authCall = calls.find((call) => call.url.endsWith("/cmd/stamgr"));
    expect(authCall?.method).toBe("POST");
    expect(JSON.parse(authCall?.body ?? "{}")).toEqual({
      cmd: "authorize-guest",
      mac: "AA:BB:CC:11:22:33",
      minutes: 60,
      up: 1024,
      down: 2048,
    });
  });

  it("sem limites, não envia up/down", async () => {
    const { transport, calls } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/cmd/stamgr")) return jsonResponse(200, { ...OK_META, data: [] });
      return null;
    });
    const client = createUnifiClient(transport);
    await client.authorizeGuest(TARGET, CREDS, "loja", {
      mac: "AA:BB:CC:11:22:33",
      minutes: 30,
    });
    const authCall = calls.find((call) => call.url.endsWith("/cmd/stamgr"));
    expect(JSON.parse(authCall?.body ?? "{}")).toEqual({
      cmd: "authorize-guest",
      mac: "AA:BB:CC:11:22:33",
      minutes: 30,
    });
  });
});

describe("getControllerInfo", () => {
  it("lê a versão no stat/sysinfo (controller legado)", async () => {
    const { transport } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/api/s/default/stat/sysinfo")) {
        return jsonResponse(200, { ...OK_META, data: [{ version: "8.5.6" }] });
      }
      return null;
    });
    const client = createUnifiClient(transport);
    const info = await client.getControllerInfo(TARGET, CREDS);
    expect(info).toEqual({ version: "8.5.6", isUnifiOs: false });
  });

  it("login 404 no legado vira para UniFi OS, retenta e persiste a flag", async () => {
    const { transport, calls } = makeTransport((call) => {
      if (call.url.endsWith("/api/login")) {
        return jsonResponse(404, { meta: { rc: "error", msg: "not found" } });
      }
      if (call.url.endsWith("/api/auth/login")) {
        return jsonResponse(200, OK_META, LOGIN_COOKIE);
      }
      if (call.url.endsWith("/proxy/network/api/s/default/stat/sysinfo")) {
        return jsonResponse(200, { ...OK_META, data: [{ version: "9.0.1" }] });
      }
      return null;
    });
    const client = createUnifiClient(transport);
    const info = await client.getControllerInfo(TARGET, CREDS);
    expect(info).toEqual({ version: "9.0.1", isUnifiOs: true });
    expect(calls.some((call) => call.url.endsWith("/api/auth/login"))).toBe(true);
    // A persistência é fire-and-forget: espera um tick antes de afirmar.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(persistUpdates).toContainEqual(
      expect.objectContaining({ is_unifi_os: true }),
    );
  });

  it("login 401 vira auth_error com mensagem em linguagem simples", async () => {
    const { transport } = makeTransport((call) => {
      if (call.url.endsWith("/api/login")) return jsonResponse(401, { meta: { rc: "error" } });
      return null;
    });
    const client = createUnifiClient(transport);
    const error = await client
      .getControllerInfo(TARGET, CREDS)
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(error).toBeInstanceOf(UnifiControllerError);
    expect(error).toMatchObject({ kind: "auth_error" });
    expect((error as Error).message).toContain("manostech-op");
  });
});

describe("getOnlineGuests", () => {
  it("filtra só convidados e usa o cache de 45s na segunda chamada", async () => {
    const { transport, calls } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/api/s/loja/stat/sta")) {
        return jsonResponse(200, {
          ...OK_META,
          data: [
            { mac: "AA:BB:CC:11:22:33", is_guest: true, ip: "192.168.1.10", hostname: "iphone", uptime: 120 },
            { mac: "AA:BB:CC:11:22:44", is_guest: false, ip: "192.168.1.11" },
            { mac: "AA:BB:CC:11:22:55", is_guest: true, ip: null, hostname: null, uptime: null },
          ],
        });
      }
      return null;
    });
    const client = createUnifiClient(transport);
    const first = await client.getOnlineGuests(TARGET, CREDS, "loja");
    expect(first).toHaveLength(2);
    expect(first[0]).toEqual({
      mac: "AA:BB:CC:11:22:33",
      ip: "192.168.1.10",
      hostname: "iphone",
      name: null,
      uptimeSeconds: 120,
    });
    const second = await client.getOnlineGuests(TARGET, CREDS, "loja");
    expect(second).toEqual(first);
    expect(calls.filter((call) => call.url.endsWith("/stat/sta"))).toHaveLength(1);
  });

  it("401 na chamada reloga 1 vez e repete", async () => {
    let staCalls = 0;
    const { transport, calls } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/api/s/loja/stat/sta")) {
        staCalls += 1;
        if (staCalls === 1) return jsonResponse(401, { meta: { rc: "error" } });
        return jsonResponse(200, { ...OK_META, data: [] });
      }
      return null;
    });
    const client = createUnifiClient(transport);
    const guests = await client.getOnlineGuests(TARGET, CREDS, "loja");
    expect(guests).toEqual([]);
    expect(calls.filter((call) => call.url.endsWith("/api/login"))).toHaveLength(2);
    expect(staCalls).toBe(2);
  });
});

describe("adoptPendingDevice", () => {
  function deviceTransport(state: number | null) {
    return makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/api/s/loja/stat/device")) {
        const data =
          state === null
            ? []
            : [{ mac: "AA:BB:CC:11:22:33", state }];
        return jsonResponse(200, { ...OK_META, data });
      }
      if (call.url.endsWith("/api/s/loja/cmd/devmgr")) {
        return jsonResponse(200, { ...OK_META, data: [] });
      }
      return null;
    });
  }

  it("adota o AP pendente (state 2) com cmd adopt", async () => {
    const { transport, calls } = deviceTransport(2);
    const client = createUnifiClient(transport);
    const result = await client.adoptPendingDevice(TARGET, CREDS, "loja", "aa:bb:cc:11:22:33");
    expect(result).toEqual({ adopted: true, reason: "adopted" });
    const adoptCall = calls.find((call) => call.url.endsWith("/cmd/devmgr"));
    expect(JSON.parse(adoptCall?.body ?? "{}")).toEqual({
      cmd: "adopt",
      mac: "AA:BB:CC:11:22:33",
    });
  });

  it("AP já adotado (state 1) não adota e explica o motivo", async () => {
    const { transport, calls } = deviceTransport(1);
    const client = createUnifiClient(transport);
    const result = await client.adoptPendingDevice(TARGET, CREDS, "loja", "AA:BB:CC:11:22:33");
    expect(result).toEqual({ adopted: false, reason: "not_pending" });
    expect(calls.some((call) => call.url.endsWith("/cmd/devmgr"))).toBe(false);
  });

  it("AP desconhecido não adota", async () => {
    const { transport, calls } = deviceTransport(null);
    const client = createUnifiClient(transport);
    const result = await client.adoptPendingDevice(TARGET, CREDS, "loja", "AA:BB:CC:11:22:33");
    expect(result).toEqual({ adopted: false, reason: "not_found" });
    expect(calls.some((call) => call.url.endsWith("/cmd/devmgr"))).toBe(false);
  });
});

describe("unauthorizeGuest", () => {
  it("chama unauthorize-guest no stamgr", async () => {
    const { transport, calls } = makeTransport((call) => {
      if (legacyLoginOk(call)) return legacyLoginOk(call)!;
      if (call.url.endsWith("/cmd/stamgr")) return jsonResponse(200, { ...OK_META, data: [] });
      return null;
    });
    const client = createUnifiClient(transport);
    await client.unauthorizeGuest(TARGET, CREDS, "loja", "AA:BB:CC:11:22:33");
    const call = calls.find((item) => item.url.endsWith("/cmd/stamgr"));
    expect(JSON.parse(call?.body ?? "{}")).toEqual({
      cmd: "unauthorize-guest",
      mac: "AA:BB:CC:11:22:33",
    });
  });
});
