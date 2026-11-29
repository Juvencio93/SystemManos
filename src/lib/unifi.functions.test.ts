import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  claimUnifiCheckin,
  finishUnifiCheckin,
  validateAuthorizeUnifiGuestInput,
} from "./unifi.functions";
import {
  validateCreateUnifiControllerInput,
  validateTestUnifiControllerInput,
} from "./unifi-controllers.functions";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261130000000_unifi_adapter_phase1.sql"),
  "utf8",
);

describe("migration unifi_adapter_phase1", () => {
  it("cria as 3 tabelas da Fase 1", () => {
    for (const table of ["unifi_controllers", "unifi_sites", "unifi_checkin_idempotency"]) {
      expect(migration).toContain(`CREATE TABLE IF NOT EXISTS public.${table}`);
    }
  });

  it("ativa o RLS nas 3 tabelas sem nenhuma política (só service_role)", () => {
    expect(migration.match(/ENABLE ROW LEVEL SECURITY/g)).toHaveLength(3);
    expect(migration).not.toMatch(/CREATE POLICY/i);
  });

  it("trava o dono do controller (revenda OU empresa) e o status do site", () => {
    expect(migration).toContain("unifi_controllers_owner_check");
    expect(migration).toContain(
      "provisioning_status IN ('pending', 'provisioned', 'manual_pending', 'failed')",
    );
    expect(migration).toContain(
      "UNIQUE (controller_id, site_name)",
    );
  });

  it("indexa ap_macs (GIN) e a trava de idempotência de 30s", () => {
    expect(migration).toContain("idx_unifi_sites_ap_macs");
    expect(migration).toContain("USING GIN (ap_macs)");
    expect(migration).toContain("idx_unifi_idempotency_lookup");
    expect(migration).toContain("(company_id, client_mac, expires_at DESC)");
    expect(migration).toContain("idx_unifi_idempotency_inflight");
    expect(migration).toContain("DEFAULT (now() + interval '30 seconds')");
    expect(migration).toContain(
      "status IN ('authorized', 'controller_unreachable', 'in_progress')",
    );
  });
});

// Fake mínimo do client Supabase para a trava de idempotência: guarda as
// linhas em memória e responde às cadeias que claim/finish usam.
type Row = Record<string, unknown>;

function makeFakeAdmin() {
  const rows: Row[] = [];
  let seq = 0;

  class FakeQuery {
    private filters: Array<(row: Row) => boolean> = [];
    private desc = false;
    private limitN: number | null = null;
    select() {
      return this;
    }
    eq(col: string, val: unknown) {
      this.filters.push((row) => row[col] === val);
      return this;
    }
    gt(col: string, val: unknown) {
      this.filters.push((row) => (row[col] as string) > (val as string));
      return this;
    }
    lte(col: string, val: unknown) {
      this.filters.push((row) => (row[col] as string) <= (val as string));
      return this;
    }
    order(_col: string, opts: { ascending: boolean }) {
      this.desc = !opts.ascending;
      return this;
    }
    limit(n: number) {
      this.limitN = n;
      return this;
    }
    private run() {
      let out = rows.filter((row) => this.filters.every((fn) => fn(row)));
      if (this.desc) out = [...out].reverse();
      if (this.limitN != null) out = out.slice(0, this.limitN);
      return out;
    }
    async maybeSingle() {
      const found = this.run();
      return { data: found[0] ?? null, error: null };
    }
    async single() {
      const found = this.run();
      return { data: found[0] ?? null, error: found[0] ? null : { message: "not found" } };
    }
  }

  const client = {
    from: (table: string) => {
      if (table !== "unifi_checkin_idempotency") {
        throw new Error(`tabela inesperada: ${table}`);
      }
      return {
        select: () => new FakeQuery(),
        insert: (row: Row) => ({
          select: () => ({
            single: async () => {
              const created: Row = {
                ...row,
                id: `id-${++seq}`,
                created_at: new Date().toISOString(),
                expires_at: new Date(Date.now() + 30_000).toISOString(),
              };
              rows.push(created);
              return { data: created, error: null };
            },
          }),
        }),
        delete: () => ({
          eq: (col: string, val: unknown) => ({
            eq: (col2: string, val2: unknown) => ({
              lte: async (col3: string, val3: unknown) => {
                for (let i = rows.length - 1; i >= 0; i -= 1) {
                  const row = rows[i]!;
                  if (row[col] === val && row[col2] === val2 && (row[col3] as string) <= (val3 as string)) {
                    rows.splice(i, 1);
                  }
                }
                return { error: null };
              },
            }),
          }),
        }),
        update: (patch: Row) => ({
          eq: async (col: string, val: unknown) => {
            for (const row of rows) {
              if (row[col] === val) Object.assign(row, patch);
            }
            return { error: null };
          },
        }),
      };
    },
  };
  return { client, rows };
}

function asAdminClient(client: unknown) {
  return client as Parameters<typeof claimUnifiCheckin>[0];
}

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const CLIENT_MAC = "AA:BB:CC:11:22:33";

describe("claimUnifiCheckin / finishUnifiCheckin", () => {
  it("o primeiro pedido trava (claimed); o segundo simultâneo não duplica", async () => {
    const { client } = makeFakeAdmin();
    const admin = asAdminClient(client);
    const first = await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    expect(first.state).toBe("claimed");
    const second = await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    expect(second.state).toBe("in_progress");
    expect(second.id).toBe(first.id);
  });

  it("depois de autorizado, o próximo pedido retorna authorized sem reenviar", async () => {
    const { client } = makeFakeAdmin();
    const admin = asAdminClient(client);
    const first = await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    expect(first.state).toBe("claimed");
    await finishUnifiCheckin(admin, { id: first.id, status: "authorized" });
    const next = await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    expect(next.state).toBe("authorized");
    expect(next.id).toBe(first.id);
  });

  it("trava vencida não bloqueia: limpa e trava de novo", async () => {
    const { client, rows } = makeFakeAdmin();
    rows.push({
      id: "id-old",
      company_id: COMPANY_ID,
      client_mac: CLIENT_MAC,
      status: "in_progress",
      created_at: new Date(Date.now() - 60_000).toISOString(),
      expires_at: new Date(Date.now() - 30_000).toISOString(),
    });
    const admin = asAdminClient(client);
    const claim = await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    expect(claim.state).toBe("claimed");
    expect(claim.id).not.toBe("id-old");
    expect(rows.some((row) => row["id"] === "id-old")).toBe(false);
  });

  it("a trava é por (empresa, MAC): outro visitante não é afetado", async () => {
    const { client } = makeFakeAdmin();
    const admin = asAdminClient(client);
    await claimUnifiCheckin(admin, { companyId: COMPANY_ID, clientMac: CLIENT_MAC });
    const other = await claimUnifiCheckin(admin, {
      companyId: COMPANY_ID,
      clientMac: "AA:BB:CC:44:55:66",
    });
    expect(other.state).toBe("claimed");
  });
});

const guestBase = {
  site: "bar-do-ze",
  clientMac: "AA:BB:CC:11:22:33",
  fullName: "Visitante Teste",
  phone: "47999998888",
  city: "Balneário Camboriú",
  consent: true,
  marketingConsent: false,
  ageGroup: "adult" as const,
  guardianName: "",
  guardianConsent: false,
};

describe("validateAuthorizeUnifiGuestInput", () => {
  it("aceita o check-in adulto completo", () => {
    expect(validateAuthorizeUnifiGuestInput(guestBase).clientMac).toBe("AA:BB:CC:11:22:33");
  });

  it("menor sem responsável ou sem aceite é rejeitado", () => {
    expect(() =>
      validateAuthorizeUnifiGuestInput({ ...guestBase, ageGroup: "minor" }),
    ).toThrow("Informe o nome do responsável");
    expect(() =>
      validateAuthorizeUnifiGuestInput({
        ...guestBase,
        ageGroup: "minor",
        guardianName: "Mãe do Visitante",
      }),
    ).toThrow("O responsável precisa autorizar");
    expect(
      validateAuthorizeUnifiGuestInput({
        ...guestBase,
        ageGroup: "minor",
        guardianName: "Mãe do Visitante",
        guardianConsent: true,
      }).ageGroup,
    ).toBe("minor");
  });

  it("rejeita sem MAC do visitante e sem consentimento LGPD", () => {
    expect(() => validateAuthorizeUnifiGuestInput({ ...guestBase, clientMac: "" })).toThrow();
    expect(() => validateAuthorizeUnifiGuestInput({ ...guestBase, consent: false })).toThrow();
  });
});

describe("validateCreateUnifiControllerInput", () => {
  const base = {
    name: "Controller Cloud Provedor",
    baseUrl: "https://unifi.provedor.com.br:8443",
    isUnifiOs: false,
    allowSelfSigned: true,
    opUsername: "manostech-op",
    opPassword: "senha-segura",
  };

  it("aceita cadastro válido", () => {
    expect(validateCreateUnifiControllerInput(base).baseUrl).toBe(base.baseUrl);
  });

  it("exige HTTPS e senha do usuário de operação", () => {
    expect(() =>
      validateCreateUnifiControllerInput({ ...base, baseUrl: "http://unifi.local:8443" }),
    ).toThrow();
    expect(() => validateCreateUnifiControllerInput({ ...base, opPassword: "" })).toThrow();
    expect(() => validateCreateUnifiControllerInput({ ...base, name: "" })).toThrow();
  });
});

describe("validateTestUnifiControllerInput", () => {
  it("aceita testar por id salvo ou por dados digitados", () => {
    expect(
      validateTestUnifiControllerInput({ controllerId: "11111111-1111-4111-8111-111111111111" })
        .controllerId,
    ).toBe("11111111-1111-4111-8111-111111111111");
    expect(
      validateTestUnifiControllerInput({
        baseUrl: "https://unifi.provedor.com.br:8443",
        username: "manostech-op",
        password: "senha",
      }).baseUrl,
    ).toBe("https://unifi.provedor.com.br:8443");
  });
});
