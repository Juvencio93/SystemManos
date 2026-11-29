/**
 * Controllers UniFi — server functions da seção "Controllers UniFi" do
 * /revendas (Fase 1 do adapter).
 *
 * O revendedor cadastra o controller dele UMA vez (URL + usuário de
 * serviço manostech-op); cada empresa cliente vira um site dentro dele.
 * As credenciais são cifradas com AES-256-GCM antes de ir ao banco
 * (`encryptSecret`); a senha NUNCA volta para o cliente — a lista devolve
 * só metadados + saúde.
 *
 * O botão "Testar Conexão" valida login + leitura da versão (stat/sysinfo)
 * e mostra a versão detectada ou o erro exato do controller.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { decryptSecret, encryptSecret } from "./crypto.server";
import { createUnifiClient, UnifiControllerError } from "./unifi-controller.server";
import type { UnifiControllerTarget } from "./unifi-controller.server";
import type { supabaseAdmin } from "@/integrations/supabase/client.server";

type AdminClient = typeof supabaseAdmin;

const createControllerInput = z.object({
  resellerId: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Informe um nome para o controller.").max(80),
  baseUrl: z
    .string()
    .trim()
    .url("Informe uma URL válida (ex.: https://unifi.provedor.com.br:8443).")
    .refine((value) => value.startsWith("https://"), "A URL do controller precisa ser HTTPS."),
  isUnifiOs: z.boolean().default(false),
  allowSelfSigned: z.boolean().default(false),
  opUsername: z.string().trim().min(1, "Informe o usuário manostech-op.").max(120),
  opPassword: z.string().min(1, "Informe a senha do usuário manostech-op."),
});

/** Validador puro (testável) do cadastro de controller. */
export function validateCreateUnifiControllerInput(data: unknown) {
  return createControllerInput.parse(data);
}

const testControllerInput = z.object({
  controllerId: z.string().uuid().optional(),
  baseUrl: z.string().trim().max(500).optional(),
  isUnifiOs: z.boolean().optional(),
  allowSelfSigned: z.boolean().optional(),
  username: z.string().trim().max(120).optional(),
  password: z.string().max(500).optional(),
});

/** Validador puro (testável) do teste de conexão. */
export function validateTestUnifiControllerInput(data: unknown) {
  return testControllerInput.parse(data);
}

type CallerScope = { kind: "adm" } | { kind: "revenda"; resellerId: string };

async function resolveCallerScope(
  supabase: AdminClient,
  userId: string,
): Promise<CallerScope> {
  const { data, error } = await supabase
    .from("user_roles")
    .select("role, reseller_id")
    .eq("user_id", userId);
  if (error) throw new Error("Não foi possível validar suas permissões.");
  if (data?.some((role) => role.role === "adm")) return { kind: "adm" };
  const resellerId = data?.find((role) => role.role === "revenda")?.reseller_id ?? null;
  if (!resellerId) throw new Error("Sua conta de revenda não está vinculada a uma rede.");
  return { kind: "revenda", resellerId };
}

export type UnifiControllerSummary = {
  id: string;
  resellerId: string | null;
  companyId: string | null;
  name: string;
  baseUrl: string;
  isUnifiOs: boolean;
  allowSelfSigned: boolean;
  opUsernameMasked: string;
  hasProvCredentials: boolean;
  lastHealthStatus: string | null;
  lastHealthCheckedAt: string | null;
  lastHealthError: string | null;
  createdAt: string;
};

/** Controllers visíveis para quem chama (revenda: só os dela; ADM: todos). */
export const listUnifiControllers = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<UnifiControllerSummary[]> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveCallerScope(supabaseAdmin, context.userId);
    let query = (supabaseAdmin as any)
      .from("unifi_controllers")
      .select(
        "id, reseller_id, company_id, name, base_url, is_unifi_os, allow_self_signed, op_username_enc, prov_username_enc, last_health_status, last_health_checked_at, last_health_error, created_at",
      )
      .order("created_at", { ascending: true });
    if (scope.kind === "revenda") query = query.eq("reseller_id", scope.resellerId);
    const { data, error } = await query;
    if (error) throw new Error("Não foi possível carregar os controllers UniFi.");
    return (data ?? []).map((row: any) => ({
      id: row.id as string,
      resellerId: (row.reseller_id as string | null) ?? null,
      companyId: (row.company_id as string | null) ?? null,
      name: row.name as string,
      baseUrl: row.base_url as string,
      isUnifiOs: row.is_unifi_os as boolean,
      allowSelfSigned: row.allow_self_signed as boolean,
      opUsernameMasked: maskUsername(decryptSecret(row.op_username_enc as string) as string),
      hasProvCredentials: Boolean(row.prov_username_enc),
      lastHealthStatus: (row.last_health_status as string | null) ?? null,
      lastHealthCheckedAt: (row.last_health_checked_at as string | null) ?? null,
      lastHealthError: (row.last_health_error as string | null) ?? null,
      createdAt: row.created_at as string,
    }));
  });

function maskUsername(username: string): string {
  if (username.length <= 4) return "****";
  return `${username.slice(0, 3)}****${username.slice(-2)}`;
}

/** Cadastra um controller UniFi (revenda: sempre na própria rede). */
export const createUnifiController = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => validateCreateUnifiControllerInput(data))
  .handler(async ({ data, context }) => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveCallerScope(supabaseAdmin, context.userId);
    const resellerId = scope.kind === "adm" ? (data.resellerId ?? null) : scope.resellerId;
    if (!resellerId) {
      throw new Error("Informe a revenda dona deste controller.");
    }
    const { data: reseller } = await supabaseAdmin
      .from("resellers")
      .select("id")
      .eq("id", resellerId)
      .maybeSingle();
    if (!reseller) throw new Error("Revenda não encontrada.");
    const { data: created, error } = await (supabaseAdmin as any)
      .from("unifi_controllers")
      .insert({
        reseller_id: resellerId,
        company_id: null,
        name: data.name,
        base_url: data.baseUrl.replace(/\/+$/, ""),
        is_unifi_os: data.isUnifiOs,
        allow_self_signed: data.allowSelfSigned,
        op_username_enc: encryptSecret(data.opUsername),
        op_password_enc: encryptSecret(data.opPassword),
        prov_username_enc: null,
        prov_password_enc: null,
      })
      .select("id")
      .single();
    if (error || !created) {
      throw new Error("Não foi possível salvar o controller. Tente de novo.");
    }
    const { logAdminAction } = await import("./admin-audit-log.server");
    await logAdminAction(supabaseAdmin, {
      userId: context.userId,
      action: "unifi.controller_create",
      companyId: null,
      details: { controller_id: created.id as string, name: data.name, base_url: data.baseUrl },
    });
    return { id: created.id as string };
  });

export type TestUnifiControllerResult = {
  ok: boolean;
  version: string | null;
  isUnifiOs: boolean | null;
  error: string | null;
};

/**
 * Testa a conexão com o controller: login + leitura da versão. Aceita um
 * controller já salvo (controllerId) ou os dados digitados no formulário
 * (antes de salvar). Nunca devolve a senha.
 */
export const testUnifiController = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .validator((data: unknown) => validateTestUnifiControllerInput(data))
  .handler(async ({ data, context }): Promise<TestUnifiControllerResult> => {
    const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
    const scope = await resolveCallerScope(supabaseAdmin, context.userId);

    let target: UnifiControllerTarget;
    let creds: { username: string; password: string };
    if (data.controllerId) {
      const { data: row } = await (supabaseAdmin as any)
        .from("unifi_controllers")
        .select("id, reseller_id, base_url, is_unifi_os, allow_self_signed, op_username_enc, op_password_enc")
        .eq("id", data.controllerId)
        .maybeSingle();
      if (!row) throw new Error("Controller não encontrado.");
      if (scope.kind === "revenda" && row.reseller_id !== scope.resellerId) {
        throw new Error("Este controller não pertence à sua revenda.");
      }
      target = {
        id: row.id as string,
        baseUrl: row.base_url as string,
        isUnifiOs: row.is_unifi_os as boolean,
        allowSelfSigned: row.allow_self_signed as boolean,
      };
      creds = {
        username: decryptSecret(row.op_username_enc as string) as string,
        password: decryptSecret(row.op_password_enc as string) as string,
      };
    } else {
      if (!data.baseUrl || !data.username || !data.password) {
        throw new Error("Informe a URL, o usuário e a senha para testar.");
      }
      if (!data.baseUrl.startsWith("https://")) {
        throw new Error("A URL do controller precisa ser HTTPS.");
      }
      target = {
        id: `test:${data.baseUrl}`,
        baseUrl: data.baseUrl.replace(/\/+$/, ""),
        isUnifiOs: data.isUnifiOs ?? false,
        allowSelfSigned: data.allowSelfSigned ?? false,
      };
      creds = { username: data.username, password: data.password };
    }

    try {
      const info = await createUnifiClient().getControllerInfo(target, creds);
      return { ok: true, version: info.version, isUnifiOs: info.isUnifiOs, error: null };
    } catch (error) {
      const message =
        error instanceof UnifiControllerError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      return { ok: false, version: null, isUnifiOs: null, error: message };
    }
  });
