import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Copy, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
  createPaidPlan,
  getBranchPixConfig,
  saveBranchPixConfig,
  setPaidMode,
  setPaidPlanActive,
  updatePaidPlan,
  type BranchPixConfigPublic,
  type PaidPlanPublic,
} from "@/lib/caixa-extra.functions";
import { minutesToHoursLabel, parseHoursToMinutes } from "@/lib/caixa-extra-plan-time";
import { PIX_PSP_OPTIONS } from "@/lib/pix-psp";

const WEEK_DAYS = [
  { key: "mon", label: "Seg" },
  { key: "tue", label: "Ter" },
  { key: "wed", label: "Qua" },
  { key: "thu", label: "Qui" },
  { key: "fri", label: "Sex" },
  { key: "sat", label: "Sáb" },
  { key: "sun", label: "Dom" },
] as const;

type DayKey = (typeof WEEK_DAYS)[number]["key"];
type ScheduleState = Record<DayKey, { enabled: boolean; open: string; close: string }>;

function emptySchedule(): ScheduleState {
  return Object.fromEntries(
    WEEK_DAYS.map((day) => [day.key, { enabled: false, open: "08:00", close: "18:00" }]),
  ) as ScheduleState;
}

function scheduleFromConfig(autoSchedule: BranchPixConfigPublic["autoSchedule"]): ScheduleState {
  const state = emptySchedule();
  if (!autoSchedule) return state;
  for (const day of WEEK_DAYS) {
    const window = autoSchedule[day.key];
    if (window) state[day.key] = { enabled: true, open: window.open, close: window.close };
  }
  return state;
}

function scheduleToPayload(state: ScheduleState) {
  const payload: Record<string, { open: string; close: string }> = {};
  for (const day of WEEK_DAYS) {
    if (state[day.key].enabled) {
      payload[day.key] = { open: state[day.key].open, close: state[day.key].close };
    }
  }
  return payload;
}

function formatBRL(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatSpeed(kbps: number | null) {
  if (kbps == null) return "Usa banda padrão da filial";
  return kbps >= 1000 ? `${(kbps / 1000).toLocaleString("pt-BR")} Mbps` : `${kbps} Kbps`;
}

function formatDuration(minutes: number) {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

function statusLabel(status: string) {
  if (status === "active") return "Ativo";
  if (status === "pending") return "Pendente — falta concluir a validação";
  if (status === "error") return "Erro na validação";
  return "Desativado";
}

type PlanFormState = {
  name: string;
  /** Tempo digitado pelo cliente, em HORAS (o sistema converte para minutos). */
  durationHours: string;
  amountReais: string;
  downloadMbps: string;
  uploadMbps: string;
};

function emptyPlanForm(): PlanFormState {
  return { name: "", durationHours: "1", amountReais: "", downloadMbps: "", uploadMbps: "" };
}

function planFormFromPlan(plan: PaidPlanPublic): PlanFormState {
  return {
    name: plan.name,
    durationHours: minutesToHoursLabel(plan.durationMinutes),
    amountReais: (plan.amountCents / 100).toFixed(2).replace(".", ","),
    downloadMbps: plan.downloadKbps == null ? "" : String(Math.round(plan.downloadKbps / 1000)),
    uploadMbps: plan.uploadKbps == null ? "" : String(Math.round(plan.uploadKbps / 1000)),
  };
}

function parseReais(value: string): number | null {
  const normalized = value.trim().replace(/\./g, "").replace(",", ".");
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

function parseMbps(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const mbps = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(mbps) || mbps <= 0) return null;
  return Math.round(mbps * 1000);
}

/**
 * O toast nunca mostra JSON nem erro técnico: se a mensagem vier com cara
 * de erro cru (JSON do Zod, stack, código), usa a genérica leiga.
 */
function friendlyToastError(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : "";
  const trimmed = message.trim();
  const looksTechnical =
    !trimmed ||
    trimmed.startsWith("[") ||
    trimmed.startsWith("{") ||
    trimmed.includes('"origin"') ||
    trimmed.includes('"code"') ||
    trimmed.includes("ZodError");
  toast.error(looksTechnical ? fallback : message);
}

/**
 * Lê o certificado EFI no navegador: .p12 vira base64, .pem vira texto.
 * O conteúdo nunca é exibido — só viaja cifrado para o servidor.
 */
function readEfiCertificateFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("read"));
    if (/\.pem$/i.test(file.name)) {
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.readAsText(file);
      return;
    }
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result as ArrayBuffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
      resolve(btoa(binary));
    };
    reader.readAsArrayBuffer(file);
  });
}

/** Dias até o certificado EFI vencer (null quando não há validade salva). */
function efiCertificateDaysLeft(expiresAt: string | null | undefined): number | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(ms)) return null;
  return Math.ceil(ms / 86_400_000);
}

export function CaixaExtraConfig({
  kind,
  targetId,
  unitName,
  defaultOpen = false,
}: {
  kind: "company" | "branch";
  targetId: string;
  unitName: string;
  /** Na rota própria (/caixa-extra) a seção é a principal e nasce aberta. */
  defaultOpen?: boolean;
}) {
  const queryClient = useQueryClient();
  const fetchConfig = useServerFn(getBranchPixConfig);
  const saveConfig = useServerFn(saveBranchPixConfig);
  const saveMode = useServerFn(setPaidMode);
  const createPlan = useServerFn(createPaidPlan);
  const updatePlan = useServerFn(updatePaidPlan);
  const togglePlan = useServerFn(setPaidPlanActive);

  const [expanded, setExpanded] = useState(defaultOpen);
  const [provider, setProvider] = useState<"asaas" | "mercadopago" | "efi">("asaas");
  const [accessToken, setAccessToken] = useState("");
  const [pixKey, setPixKey] = useState("");
  const [pixKeyError, setPixKeyError] = useState<string | null>(null);
  const [pixKeyType, setPixKeyType] = useState<"cpf" | "cnpj" | "email" | "phone" | "random">(
    "random",
  );
  const [pixKeyHolder, setPixKeyHolder] = useState("");
  // EFI Bank: client_id/secret + certificado nunca voltam do servidor —
  // o campo só é enviado quando preenchido (vazio = preservar o salvo).
  const [efiClientId, setEfiClientId] = useState("");
  const [efiClientSecret, setEfiClientSecret] = useState("");
  const [efiCertificate, setEfiCertificate] = useState("");
  const [efiCertificateFileName, setEfiCertificateFileName] = useState("");
  const [efiCertificatePassword, setEfiCertificatePassword] = useState("");
  const [efiSandbox, setEfiSandbox] = useState(false);
  const [efiCertificateError, setEfiCertificateError] = useState<string | null>(null);
  const [manualOverride, setManualOverride] = useState(false);
  const [schedule, setSchedule] = useState<ScheduleState>(emptySchedule);
  const [formLoadedFor, setFormLoadedFor] = useState<string | null>(null);

  const [planForm, setPlanForm] = useState<PlanFormState>(emptyPlanForm);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [showPlanForm, setShowPlanForm] = useState(false);

  const queryKey = ["caixa-extra-config", kind, targetId];
  const { data, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () => fetchConfig({ data: { kind, targetId } }),
  });
  const config =
    (
      data as
        | {
            config?: BranchPixConfigPublic | null;
            plans?: PaidPlanPublic[];
            migrationRequired?: boolean;
          }
        | undefined
    )?.config ?? null;
  const plans = (data as { plans?: PaidPlanPublic[] } | undefined)?.plans ?? [];
  const migrationRequired = Boolean(
    (data as { migrationRequired?: boolean } | undefined)?.migrationRequired,
  );

  useEffect(() => {
    if (!config || formLoadedFor === config.id) return;
    setProvider(
      config.provider === "mercadopago" || config.provider === "efi" ? config.provider : "asaas",
    );
    setAccessToken("");
    setPixKey(config.pixKey ?? "");
    setPixKeyError(null);
    setPixKeyType((config.pixKeyType as typeof pixKeyType) ?? "random");
    setPixKeyHolder(config.pixKeyHolder ?? "");
    setEfiClientId("");
    setEfiClientSecret("");
    setEfiCertificate("");
    setEfiCertificateFileName("");
    setEfiCertificatePassword("");
    setEfiCertificateError(null);
    setEfiSandbox(config.efiSandbox === true);
    setManualOverride(config.manualOverride);
    setSchedule(scheduleFromConfig(config.autoSchedule));
    setFormLoadedFor(config.id);
  }, [config, formLoadedFor]);

  // NUNCA resetar `formLoadedFor` aqui: durante o refetch a query ainda
  // devolve a config ANTIGA, e o efeito de sincronização a usaria para
  // apagar o que acabou de ser salvo (bug do horário, 05/12: após salvar,
  // a tela mostrava todos os dias desativados até o reload). O formulário
  // local é a fonte da verdade após um salvamento bem-sucedido; a
  // sincronização só roda quando o id da config muda (outra unidade ou
  // config criada agora).
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey });
  };

  const saveMutation = useMutation({
    mutationFn: () =>
      saveConfig({
        data: {
          kind,
          targetId,
          provider,
          pixKey,
          pixKeyType,
          pixKeyHolder: pixKeyHolder || undefined,
          accessToken: provider === "efi" ? undefined : accessToken || undefined,
          ...(provider === "efi"
            ? {
                efiClientId: efiClientId || undefined,
                efiClientSecret: efiClientSecret || undefined,
                efiCertificate: efiCertificate || undefined,
                efiCertificatePassword: efiCertificatePassword || undefined,
                efiSandbox,
              }
            : {}),
          manualOverride,
          autoSchedule: scheduleToPayload(schedule),
          timezone: config?.timezone ?? "America/Sao_Paulo",
          graceCircuitBreakerPerHour: config?.graceCircuitBreakerPerHour ?? 25,
          graceBackoffThreshold: config?.graceBackoffThreshold ?? 5,
        },
      }),
    onSuccess: (result: any) => {
      if (result?.manualWebhookUrl) {
        toast.success(
          provider === "efi"
            ? "Configuração salva. Cole a URL do webhook no painel da Efí."
            : "Configuração salva. Cole a URL do webhook no painel do Mercado Pago.",
        );
      } else {
        toast.success("Recebimento Pix validado e salvo.");
      }
      // O token digitado não fica no campo após salvar (antes o efeito de
      // sincronização limpava; agora o invalidate não reseta mais o form).
      setAccessToken("");
      setEfiClientSecret("");
      setEfiCertificate("");
      setEfiCertificateFileName("");
      setEfiCertificatePassword("");
      invalidate();
    },
    onError: (error: Error) =>
      friendlyToastError(error, "Não foi possível salvar. Confira os campos e tente de novo."),
  });

  const modeMutation = useMutation({
    mutationFn: (nextManual: boolean) =>
      saveMode({
        data: {
          kind,
          targetId,
          manualOverride: nextManual,
          autoSchedule: scheduleToPayload(schedule),
        },
      }),
    onSuccess: (_result: any, nextManual: boolean) => {
      setManualOverride(nextManual);
      toast.success(nextManual ? "Cobrança ativada agora." : "Cobrança manual desligada.");
      invalidate();
    },
    onError: (error: Error) =>
      friendlyToastError(error, "Não foi possível mudar o modo. Tente de novo."),
  });

  // Salvar só o horário: grava via setPaidMode (que cria a linha da filial
  // em `pending` quando ainda não existe), sem depender do Recebimento Pix.
  const scheduleMutation = useMutation({
    mutationFn: () =>
      saveMode({
        data: {
          kind,
          targetId,
          manualOverride,
          autoSchedule: scheduleToPayload(schedule),
        },
      }),
    onSuccess: () => {
      toast.success("Horário salvo.");
      invalidate();
    },
    onError: (error: Error) =>
      friendlyToastError(error, "Não foi possível salvar o horário. Tente de novo."),
  });

  const planMutation = useMutation({
    mutationFn: () => {
      const amountCents = parseReais(planForm.amountReais);
      const durationMinutes = parseHoursToMinutes(planForm.durationHours);
      if (!amountCents) throw new Error("Informe um valor válido em reais.");
      if (durationMinutes == null) {
        throw new Error("Informe o tempo em horas (ex.: 1 ou 1,5).");
      }
      if (durationMinutes < 5 || durationMinutes > 1440) {
        throw new Error("O tempo precisa ser de 5 minutos a 24 horas.");
      }
      const payload = {
        kind,
        targetId,
        name: planForm.name.trim(),
        durationMinutes,
        amountCents,
        downloadKbps: parseMbps(planForm.downloadMbps),
        uploadKbps: parseMbps(planForm.uploadMbps),
      };
      return editingPlanId
        ? updatePlan({ data: { ...payload, planId: editingPlanId } })
        : createPlan({ data: payload });
    },
    onSuccess: () => {
      toast.success(editingPlanId ? "Plano atualizado." : "Plano criado.");
      setPlanForm(emptyPlanForm());
      setEditingPlanId(null);
      setShowPlanForm(false);
      invalidate();
    },
    onError: (error: Error) =>
      friendlyToastError(
        error,
        "Não foi possível salvar o plano. Confira os campos e tente de novo.",
      ),
  });

  const togglePlanMutation = useMutation({
    mutationFn: (input: { planId: string; isActive: boolean }) =>
      togglePlan({ data: { kind, targetId, planId: input.planId, isActive: input.isActive } }),
    onSuccess: (_result, input) => {
      toast.success(input.isActive ? "Plano ativado." : "Plano desativado.");
      invalidate();
    },
    onError: (error: Error) =>
      friendlyToastError(error, "Não foi possível mudar o plano. Tente de novo."),
  });

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copiado.`);
    } catch {
      toast.error("Não foi possível copiar. Selecione o texto manualmente.");
    }
  };

  if (kind === "company") {
    return (
      <div className="rounded-lg border border-border p-3 text-sm text-muted-foreground">
        O Caixa Extra é configurado por filial. Abra a filial para configurar o Recebimento Pix.
      </div>
    );
  }

  return (
    <Card className="glass-panel border-primary/20">
      <CardHeader>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="flex w-full items-center text-left"
        >
          <CardTitle>Caixa Extra — venda de Wi-Fi por tempo (PIX)</CardTitle>
          <span className="ml-auto text-primary">{expanded ? "−" : "+"}</span>
        </button>
        <CardDescription>
          Venda acesso por tempo sem transformar o comprador em lead. O dinheiro cai direto na conta
          do estabelecimento. {unitName}
        </CardDescription>
      </CardHeader>
      {expanded && (
        <CardContent className="space-y-6">
          {isLoading && <p className="text-sm text-muted-foreground">Carregando...</p>}
          {isError && (
            <p className="text-sm text-red-400">Não foi possível carregar a configuração.</p>
          )}
          {migrationRequired && (
            <p className="rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-sm">
              A tabela do Caixa Extra ainda não existe no banco. Aplique a migration{" "}
              <code>20261205120000_caixa_extra_foundation.sql</code> no SQL Editor do Supabase para
              liberar esta tela.
            </p>
          )}

          <div className="space-y-3">
            <h3 className="font-semibold">Recebimento Pix</h3>
            {config && (
              <p className="text-xs text-muted-foreground">
                Status: {statusLabel(config.status)}
                {config.lastValidatedAt
                  ? ` · última validação ${new Date(config.lastValidatedAt).toLocaleString("pt-BR")}`
                  : ""}
                {config.hasAccessToken && config.maskedAccessToken
                  ? ` · token ${config.maskedAccessToken}`
                  : ""}
              </p>
            )}
            {config?.lastError && <p className="text-xs text-red-400">{config.lastError}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`pix-provider-${targetId}`}>Provedor de pagamento</Label>
                <Select
                  value={provider}
                  onValueChange={(value) => setProvider(value as "asaas" | "mercadopago" | "efi")}
                >
                  <SelectTrigger id={`pix-provider-${targetId}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PIX_PSP_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.provider}
                        value={option.provider}
                        disabled={!option.available}
                      >
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  O cliente escolhe uma das três opções. A EFI Bank exige o certificado .p12/.pem da
                  conta Efí — é a opção mais trabalhosa de configurar.
                </p>
                {provider === "efi" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setProvider("asaas")}
                  >
                    Trocar para Asaas (recomendado) — sem perder os planos
                  </Button>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`pix-key-type-${targetId}`}>Tipo da chave Pix</Label>
                <Select
                  value={pixKeyType}
                  onValueChange={(value) => setPixKeyType(value as typeof pixKeyType)}
                >
                  <SelectTrigger id={`pix-key-type-${targetId}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="random">Aleatória</SelectItem>
                    <SelectItem value="cpf">CPF</SelectItem>
                    <SelectItem value="cnpj">CNPJ</SelectItem>
                    <SelectItem value="email">E-mail</SelectItem>
                    <SelectItem value="phone">Telefone</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`pix-key-${targetId}`}>Chave Pix</Label>
                <Input
                  id={`pix-key-${targetId}`}
                  value={pixKey}
                  onChange={(e) => {
                    setPixKey(e.target.value);
                    if (pixKeyError) setPixKeyError(null);
                  }}
                  placeholder="Chave Pix da conta do estabelecimento"
                  aria-invalid={pixKeyError ? true : undefined}
                />
                {pixKeyError && <p className="text-xs text-red-400">{pixKeyError}</p>}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`pix-holder-${targetId}`}>Titular da chave</Label>
                <Input
                  id={`pix-holder-${targetId}`}
                  value={pixKeyHolder}
                  onChange={(e) => setPixKeyHolder(e.target.value)}
                  placeholder="Nome do titular (opcional)"
                />
              </div>
              {provider !== "efi" && (
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`pix-token-${targetId}`}>Token de acesso do provedor</Label>
                  <Input
                    id={`pix-token-${targetId}`}
                    type="password"
                    value={accessToken}
                    onChange={(e) => setAccessToken(e.target.value)}
                    placeholder={
                      config?.hasAccessToken
                        ? `Token salvo (${config.maskedAccessToken ?? "****"}) — cole um novo só para trocar`
                        : "Cole o token de produção do provedor"
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    Use o token de <strong>produção</strong> — chave de testes é recusada. O token é
                    cifrado antes de ir ao banco e nunca é exibido de volta.
                  </p>
                </div>
              )}
            </div>
            {provider === "efi" && (
              <div className="space-y-3 rounded-lg border border-border p-3">
                <h4 className="font-semibold text-sm">Dados da EFI Bank</h4>
                <p className="text-xs text-muted-foreground">
                  Crie a aplicação no item “API” da conta Efí e gere o certificado .p12 em “Meus
                  Certificados”. Na aplicação, marque só <strong>Cobrança</strong> (criar e
                  consultar), <strong>QR Code</strong>, <strong>Webhook</strong> e{" "}
                  <strong>consultar Pix</strong>.
                </p>
                <p className="rounded-lg border border-red-400/40 bg-red-400/10 p-2 text-xs text-red-300">
                  Atenção: deixe <strong>desmarcado o “Envio de PIX”</strong> na aplicação Efí. Com
                  ele marcado, o ManosTech recusa a configuração — o envio permitiria movimentar o
                  dinheiro da conta.
                </p>
                {config?.hasEfiCertificate &&
                  (() => {
                    const daysLeft = efiCertificateDaysLeft(config.certificateExpiresAt);
                    if (daysLeft === null) return null;
                    if (daysLeft <= 30) {
                      return (
                        <p className="rounded-lg border border-amber-300/25 bg-amber-300/5 p-2 text-xs">
                          Seu certificado EFI vence em {daysLeft} dia{daysLeft === 1 ? "" : "s"} —
                          suba o novo certificado antes do vencimento para não parar de vender.
                        </p>
                      );
                    }
                    return (
                      <p className="text-xs text-muted-foreground">
                        Certificado EFI válido até{" "}
                        {new Date(config.certificateExpiresAt as string).toLocaleDateString(
                          "pt-BR",
                        )}
                        {config.efiSandbox ? " · ambiente de testes (homologação)" : ""}.
                      </p>
                    );
                  })()}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={`efi-client-id-${targetId}`}>Client ID da aplicação</Label>
                    <Input
                      id={`efi-client-id-${targetId}`}
                      value={efiClientId}
                      onChange={(e) => setEfiClientId(e.target.value)}
                      placeholder={
                        config?.maskedEfiClientId
                          ? `Salvo (${config.maskedEfiClientId}) — cole um novo só para trocar`
                          : "Client ID da aplicação Efí"
                      }
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`efi-client-secret-${targetId}`}>Client Secret</Label>
                    <Input
                      id={`efi-client-secret-${targetId}`}
                      type="password"
                      value={efiClientSecret}
                      onChange={(e) => setEfiClientSecret(e.target.value)}
                      placeholder={
                        config?.hasEfiCertificate
                          ? "Salvo — cole um novo só para trocar"
                          : "Client Secret da aplicação Efí"
                      }
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`efi-certificate-${targetId}`}>Certificado .p12 ou .pem</Label>
                    <Input
                      id={`efi-certificate-${targetId}`}
                      type="file"
                      accept=".p12,.pfx,.pem"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        setEfiCertificateError(null);
                        try {
                          const content = await readEfiCertificateFile(file);
                          setEfiCertificate(content);
                          setEfiCertificateFileName(file.name);
                        } catch {
                          setEfiCertificateError(
                            "Não consegui ler esse arquivo. Confira se é o .p12 ou .pem gerado na conta Efí.",
                          );
                        }
                      }}
                    />
                    <p className="text-xs text-muted-foreground">
                      {efiCertificateFileName
                        ? `Arquivo pronto para enviar: ${efiCertificateFileName}`
                        : config?.hasEfiCertificate
                          ? "Certificado salvo — envie um novo só para trocar."
                          : "Baixe o certificado em “Meus Certificados” na conta Efí."}
                    </p>
                    {efiCertificateError && (
                      <p className="text-xs text-red-400">{efiCertificateError}</p>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`efi-cert-password-${targetId}`}>
                      Senha do certificado (se tiver)
                    </Label>
                    <Input
                      id={`efi-cert-password-${targetId}`}
                      type="password"
                      value={efiCertificatePassword}
                      onChange={(e) => setEfiCertificatePassword(e.target.value)}
                      placeholder="Normalmente o .p12 da Efí não tem senha"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <Switch
                    checked={efiSandbox}
                    onCheckedChange={(checked) => setEfiSandbox(checked)}
                  />
                  <span className="text-sm">
                    {efiSandbox
                      ? "Ambiente de testes (homologação) — só para testar, sem dinheiro real."
                      : "Ambiente de produção — dinheiro real."}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  O certificado e as chaves são cifrados antes de ir ao banco e nunca são exibidos
                  de volta. Ao salvar, o sistema testa o certificado e as chaves na Efí e confirma
                  que a chave Pix existe na conta.
                </p>
              </div>
            )}
            {config?.manualWebhookUrl && (
              <div className="rounded-lg border border-amber-300/25 bg-amber-300/5 p-3 text-sm">
                <p className="font-semibold">
                  Cole esta URL no painel {provider === "efi" ? "da Efí" : "do Mercado Pago"}
                </p>
                <p className="text-muted-foreground">
                  O cadastro automático do webhook não foi possível. Enquanto a URL não for colada,
                  a confirmação continua funcionando pelo botão “Já paguei, verificar agora”.
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="break-all text-xs">{config.manualWebhookUrl}</code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => copyText(config.manualWebhookUrl ?? "", "URL")}
                  >
                    <Copy className="size-4" /> Copiar URL
                  </Button>
                </div>
              </div>
            )}
            <Button
              type="button"
              disabled={saveMutation.isPending || migrationRequired}
              onClick={() => {
                if (!pixKey.trim()) {
                  setPixKeyError("Informe a chave Pix.");
                  return;
                }
                saveMutation.mutate();
              }}
            >
              {saveMutation.isPending && <Loader2 className="size-4 animate-spin" />}
              Validar e salvar Recebimento Pix
            </Button>
            <p className="text-xs text-muted-foreground">
              {provider === "efi"
                ? "Ao salvar, o sistema testa o certificado e as chaves na Efí, confirma que a chave Pix existe na conta e cadastra o webhook. Se algo falhar, nada é salvo como ativo."
                : "Ao salvar, o sistema testa o token no provedor, confirma que é de produção e que existe chave Pix ativa, e cadastra o webhook. Se algo falhar, nada é salvo como ativo."}
            </p>
          </div>

          <div className="space-y-3">
            <h3 className="font-semibold">Modo de cobrança</h3>
            <div className="flex items-center gap-3">
              <Switch
                checked={manualOverride}
                disabled={modeMutation.isPending || migrationRequired}
                onCheckedChange={(checked) => modeMutation.mutate(checked)}
              />
              <span className="text-sm">
                {manualOverride
                  ? "Cobrança ativa agora — novas conexões caem no portal pago."
                  : "Cobrança manual desligada — vale o horário de funcionamento abaixo."}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Quem já está conectado fica até sair; a troca só vale para novas conexões. O modo
              manual ignora o horário até ser desligado.
            </p>
            {config?.status !== "active" && (
              <p className="text-xs text-muted-foreground">
                Sem o Recebimento Pix ativo, a cobrança fica só preparada — novas conexões continuam
                no Wi-Fi grátis até o PSP ser validado.
              </p>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              {WEEK_DAYS.map((day) => (
                <div
                  key={day.key}
                  className="flex items-center gap-2 rounded-lg border border-border p-2"
                >
                  <Switch
                    checked={schedule[day.key].enabled}
                    onCheckedChange={(checked) =>
                      setSchedule((prev) => ({
                        ...prev,
                        [day.key]: { ...prev[day.key], enabled: checked },
                      }))
                    }
                  />
                  <span className="w-8 text-sm">{day.label}</span>
                  <Input
                    type="time"
                    aria-label={`Abertura de ${day.label}`}
                    disabled={!schedule[day.key].enabled}
                    value={schedule[day.key].open}
                    onChange={(e) =>
                      setSchedule((prev) => ({
                        ...prev,
                        [day.key]: { ...prev[day.key], open: e.target.value },
                      }))
                    }
                  />
                  <span className="text-xs text-muted-foreground">às</span>
                  <Input
                    type="time"
                    aria-label={`Fechamento de ${day.label}`}
                    disabled={!schedule[day.key].enabled}
                    value={schedule[day.key].close}
                    onChange={(e) =>
                      setSchedule((prev) => ({
                        ...prev,
                        [day.key]: { ...prev[day.key], close: e.target.value },
                      }))
                    }
                  />
                </div>
              ))}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={scheduleMutation.isPending || migrationRequired}
              onClick={() => scheduleMutation.mutate()}
            >
              {scheduleMutation.isPending && <Loader2 className="size-4 animate-spin" />}
              Salvar horário
            </Button>
            <p className="text-xs text-muted-foreground">
              Horário de funcionamento no fuso {config?.timezone ?? "America/Sao_Paulo"}. Fora do
              horário, o portal vira pago. O horário é gravado pelo botão “Salvar horário” — sem
              precisar do Recebimento Pix configurado.
            </p>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold">Planos Caixa Extra</h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={migrationRequired}
                onClick={() => {
                  setPlanForm(emptyPlanForm());
                  setEditingPlanId(null);
                  setShowPlanForm((value) => !value);
                }}
              >
                <Plus className="size-4" /> Novo plano
              </Button>
            </div>
            {plans.length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum plano cadastrado ainda.</p>
            )}
            {config?.status !== "active" && (
              <p className="text-sm text-muted-foreground">
                Os planos só começam a vender depois que o Recebimento Pix estiver configurado e
                ativo.
              </p>
            )}
            <ul className="space-y-2">
              {plans.map((plan) => (
                <li
                  key={plan.id}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3"
                >
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {plan.name} · {formatDuration(plan.durationMinutes)} ·{" "}
                      {formatBRL(plan.amountCents)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Download {formatSpeed(plan.downloadKbps)} · Upload{" "}
                      {formatSpeed(plan.uploadKbps)}
                      {!plan.isActive ? " · Desativado" : ""}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setPlanForm(planFormFromPlan(plan));
                      setEditingPlanId(plan.id);
                      setShowPlanForm(true);
                    }}
                  >
                    Editar
                  </Button>
                  <Switch
                    checked={plan.isActive}
                    aria-label={`Ativar plano ${plan.name}`}
                    disabled={togglePlanMutation.isPending}
                    onCheckedChange={(checked) =>
                      togglePlanMutation.mutate({ planId: plan.id, isActive: checked })
                    }
                  />
                </li>
              ))}
            </ul>
            {showPlanForm && (
              <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`plan-name-${targetId}`}>Nome do plano</Label>
                  <Input
                    id={`plan-name-${targetId}`}
                    value={planForm.name}
                    onChange={(e) => setPlanForm((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="Ex.: 1 hora"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`plan-duration-${targetId}`}>Tempo (horas)</Label>
                  <Input
                    id={`plan-duration-${targetId}`}
                    inputMode="decimal"
                    value={planForm.durationHours}
                    onChange={(e) =>
                      setPlanForm((prev) => ({ ...prev, durationHours: e.target.value }))
                    }
                    placeholder="Ex.: 1 ou 1,5"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`plan-amount-${targetId}`}>Preço (R$)</Label>
                  <Input
                    id={`plan-amount-${targetId}`}
                    inputMode="decimal"
                    value={planForm.amountReais}
                    onChange={(e) =>
                      setPlanForm((prev) => ({ ...prev, amountReais: e.target.value }))
                    }
                    placeholder="5,00"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`plan-download-${targetId}`}>Download (Mbps, opcional)</Label>
                  <Input
                    id={`plan-download-${targetId}`}
                    inputMode="decimal"
                    value={planForm.downloadMbps}
                    onChange={(e) =>
                      setPlanForm((prev) => ({ ...prev, downloadMbps: e.target.value }))
                    }
                    placeholder="20"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`plan-upload-${targetId}`}>Upload (Mbps, opcional)</Label>
                  <Input
                    id={`plan-upload-${targetId}`}
                    inputMode="decimal"
                    value={planForm.uploadMbps}
                    onChange={(e) =>
                      setPlanForm((prev) => ({ ...prev, uploadMbps: e.target.value }))
                    }
                    placeholder="10"
                  />
                </div>
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  Download e upload em branco usam a banda padrão da filial. Editar um plano nunca
                  muda passes já vendidos.
                </p>
                <div className="flex gap-2 sm:col-span-2">
                  <Button
                    type="button"
                    disabled={planMutation.isPending}
                    onClick={() => planMutation.mutate()}
                  >
                    {planMutation.isPending && <Loader2 className="size-4 animate-spin" />}
                    {editingPlanId ? "Salvar plano" : "Criar plano"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setShowPlanForm(false);
                      setEditingPlanId(null);
                      setPlanForm(emptyPlanForm());
                    }}
                  >
                    Cancelar
                  </Button>
                </div>
              </div>
            )}
          </div>
        </CardContent>
      )}
    </Card>
  );
}
