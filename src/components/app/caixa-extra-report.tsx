/**
 * Caixa Extra — relatório de vendas por filial.
 *
 * O cliente olha e vê na hora quanto o Wi-Fi vendeu: números grandes,
 * gráficos animados (Recharts, mesmo padrão do dashboard do cliente) com
 * o valor aparecendo ao passar o mouse, horário de pico em destaque e as
 * últimas vendas. Cores vivas: verde para o dinheiro, âmbar para o pico.
 */
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Banknote, Clock3, Copy, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  ResponsiveContainer,
  Tooltip as ReTooltip,
  XAxis,
  YAxis,
} from "recharts";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  checkPixPassPayment,
  getPixSettleHealth,
  listCaixaExtraSalesReport,
  regeneratePixRescueCode,
  type CheckPixPassPaymentResult,
} from "@/lib/caixa-extra.functions";
import { countAxisTicks, salesAxisTicks } from "@/lib/caixa-extra-report";
import { formatRescueCode } from "@/lib/pix-portal";

function formatBRL(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatHour(hour: number) {
  return `${String(hour).padStart(2, "0")}h`;
}

function formatPeakHour(hour: number) {
  const next = (hour + 1) % 24;
  return `${formatHour(hour)} – ${formatHour(next)}`;
}

function SalesTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: { payload: { revenueCents: number; sales: number } }[];
  label?: string | number;
}) {
  if (!active || !payload || payload.length === 0) return null;
  const point = payload[0]?.payload;
  if (!point) return null;
  return (
    <div
      style={{
        background: "#0a0f1e",
        border: "1px solid rgba(16,185,129,0.4)",
        borderRadius: 8,
        fontSize: 12,
        padding: "8px 10px",
        color: "#e2e8f0",
      }}
    >
      <p style={{ fontWeight: 700, marginBottom: 4 }}>{label}</p>
      <p>Vendido: {formatBRL(point.revenueCents)}</p>
      <p>
        {point.sales} {point.sales === 1 ? "venda" : "vendas"}
      </p>
    </div>
  );
}

export function CaixaExtraReport({ branchId }: { branchId: string }) {
  const [copiedRescueCode, setCopiedRescueCode] = useState<string | null>(null);
  const [checkTxid, setCheckTxid] = useState("");
  const [checkResult, setCheckResult] = useState<CheckPixPassPaymentResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [regeneratingPassId, setRegeneratingPassId] = useState<string | null>(null);
  const [newCodeByPassId, setNewCodeByPassId] = useState<Record<string, string>>({});
  const queryClient = useQueryClient();
  const fetchReport = useServerFn(listCaixaExtraSalesReport);
  const reportQuery = useQuery({
    queryKey: ["caixa-extra-sales-report", branchId],
    queryFn: () => fetchReport({ data: { branchId } }),
    retry: false,
  });
  // Saúde da confirmação automática (Fase 1, A10): revalida a cada 1 min.
  const fetchHealth = useServerFn(getPixSettleHealth);
  const healthQuery = useQuery({
    queryKey: ["caixa-extra-settle-health", branchId],
    queryFn: () => fetchHealth({ data: { branchId } }),
    retry: false,
    refetchInterval: 60_000,
  });
  const fetchCheck = useServerFn(checkPixPassPayment);
  const fetchRegenerate = useServerFn(regeneratePixRescueCode);

  const report = reportQuery.data?.report;
  const health = healthQuery.data;
  const stuckPendingPasses = reportQuery.data?.stuckPendingPasses ?? [];

  async function runCheckPayment() {
    if (!checkTxid.trim() || checking) return;
    setChecking(true);
    try {
      const result = await fetchCheck({ data: { branchId, txid: checkTxid.trim() } });
      setCheckResult(result);
    } catch (error) {
      setCheckResult({
        status: "not_found",
        message:
          error instanceof Error ? error.message : "Não consegui conferir agora. Tente de novo.",
        planName: null,
        amountCents: null,
        expiresAt: null,
      });
    } finally {
      setChecking(false);
    }
  }

  async function regenerateCode(passId: string) {
    if (regeneratingPassId) return;
    setRegeneratingPassId(passId);
    try {
      const result = await fetchRegenerate({ data: { branchId, passId } });
      setNewCodeByPassId((prev) => ({ ...prev, [passId]: result.rescueCode }));
      await queryClient.invalidateQueries({
        queryKey: ["caixa-extra-sales-report", branchId],
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Não consegui gerar um novo código.",
      );
    } finally {
      setRegeneratingPassId(null);
    }
  }

  if (reportQuery.isLoading) {
    return (
      <Card className="glass-panel border-emerald-400/20">
        <CardContent className="py-6 text-sm text-muted-foreground">
          Carregando as vendas...
        </CardContent>
      </Card>
    );
  }

  if (reportQuery.isError || !report) {
    return (
      <Card className="glass-panel border-red-400/30">
        <CardContent className="py-6 text-sm text-red-300">
          Não foi possível carregar as vendas. Tente recarregar a página.
        </CardContent>
      </Card>
    );
  }

  const hasSales = report.sales30d > 0;
  const maxDaily = Math.max(0, ...report.dailySeries.map((day) => day.revenueCents));
  const dailyTicks = salesAxisTicks(maxDaily);
  const dailyDomainMax = dailyTicks[dailyTicks.length - 1] ?? 0;
  const maxHourlySales = Math.max(0, ...report.hourlySeries.map((bucket) => bucket.sales));
  const dailyData = report.dailySeries.map((day) => ({
    ...day,
    fill: day.revenueCents === maxDaily && day.revenueCents > 0 ? "#10b981" : "#10b98199",
  }));
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="glass-panel border-emerald-400/30">
          <CardContent className="pt-4">
            <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
              <Banknote className="size-4" /> Vendido hoje
            </p>
            <p className="font-display mt-1 text-3xl font-black tracking-tight text-[#00e676]">
              {formatBRL(report.revenueTodayCents)}
            </p>
            <p className="text-xs text-muted-foreground">
              {report.salesToday} {report.salesToday === 1 ? "venda" : "vendas"} hoje
            </p>
          </CardContent>
        </Card>
        <Card className="glass-panel border-emerald-400/20">
          <CardContent className="pt-4">
            <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
              <TrendingUp className="size-4" /> Últimos 7 dias
            </p>
            <p className="font-display mt-1 text-3xl font-black tracking-tight">
              {formatBRL(report.revenue7dCents)}
            </p>
            <p className="text-xs text-muted-foreground">
              {report.sales7d} {report.sales7d === 1 ? "venda" : "vendas"}
            </p>
          </CardContent>
        </Card>
        <Card className="glass-panel border-emerald-400/20">
          <CardContent className="pt-4">
            <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-300">
              <TrendingUp className="size-4" /> Últimos 30 dias
            </p>
            <p className="font-display mt-1 text-3xl font-black tracking-tight">
              {formatBRL(report.revenue30dCents)}
            </p>
            <p className="text-xs text-muted-foreground">
              Ticket médio {formatBRL(report.averageTicketCents)}
            </p>
          </CardContent>
        </Card>
        <Card className="glass-panel border-amber-400/30">
          <CardContent className="pt-4">
            <p className="flex items-center gap-1.5 text-xs font-medium text-amber-300">
              <Clock3 className="size-4" /> Horário de pico
            </p>
            <p className="font-display mt-1 text-3xl font-black tracking-tight text-amber-300">
              {report.peakHour ? formatPeakHour(report.peakHour.hour) : "—"}
            </p>
            <p className="text-xs text-muted-foreground">
              {report.peakHour
                ? `${report.peakHour.sales} ${report.peakHour.sales === 1 ? "venda" : "vendas"} nesse horário (30 dias)`
                : "Sem vendas ainda"}
            </p>
          </CardContent>
        </Card>
      </div>

      {health ? (
        <Card
          className={
            health.status === "ok"
              ? "glass-panel border-emerald-400/20"
              : health.status === "warning"
                ? "glass-panel border-amber-400/30"
                : health.status === "problem"
                  ? "glass-panel border-red-400/30"
                  : "glass-panel border-white/10"
          }
        >
          <CardContent className="py-3">
            <p className="text-sm">
              <span className="font-semibold">Confirmação automática: </span>
              {health.message}
            </p>
          </CardContent>
        </Card>
      ) : null}

      {stuckPendingPasses.length > 0 ? (
        <Card className="glass-panel border-red-400/30">
          <CardContent className="py-3">
            <p className="text-sm font-semibold text-red-300">
              {stuckPendingPasses.length === 1
                ? "1 venda aguardando confirmação — o recebimento atual não consegue confirmá-la"
                : `${stuckPendingPasses.length} vendas aguardando confirmação — o recebimento atual não consegue confirmá-las`}
            </p>
            <ul className="mt-2 divide-y divide-white/5">
              {stuckPendingPasses.map((pass) => (
                <li
                  key={pass.txid}
                  className="flex items-center justify-between gap-2 py-2 text-sm"
                >
                  <span>
                    <span className="font-medium">{pass.planName ?? "Plano"}</span>{" "}
                    <span className="text-muted-foreground">
                      · {pass.oldProviderLabel} ·{" "}
                      {new Date(pass.createdAt).toLocaleString("pt-BR", {
                        day: "2-digit",
                        month: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                    <span className="mt-0.5 block font-mono text-xs text-muted-foreground">
                      {pass.txid}
                    </span>
                  </span>
                  <span className="font-display font-bold text-red-300">
                    {formatBRL(pass.amountCents)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-sm text-muted-foreground">
              Essas vendas foram feitas no recebimento antigo e o sistema não
              consegue confirmar o pagamento com a configuração atual. Volte o
              recebimento para o PSP da venda, com o token dele, para a
              confirmação automática liberar — ou aguarde a expiração do código.
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card className="glass-panel border-emerald-400/20">
        <CardHeader>
          <CardTitle className="text-base">Vendas por dia — últimos 7 dias</CardTitle>
        </CardHeader>
        <CardContent>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={dailyData} margin={{ top: 20, right: 8, bottom: 0, left: -12 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
              <XAxis
                dataKey="label"
                tick={{ fill: "#9BA8AB", fontSize: 11 }}
                tickLine={false}
                axisLine={{ stroke: "rgba(255,255,255,0.1)" }}
              />
              <YAxis
                tick={{ fill: "#9BA8AB", fontSize: 11 }}
                tickLine={false}
                axisLine={false}
                ticks={dailyTicks}
                domain={[0, Math.max(dailyDomainMax * 1.15, 1)]}
                tickFormatter={(value: number) => `R$ ${(value / 100).toFixed(0)}`}
                allowDecimals={false}
              />
              <ReTooltip content={<SalesTooltip />} />
              <Bar dataKey="revenueCents" name="revenueCents" radius={[6, 6, 0, 0]} barSize={40} animationDuration={700}>
                {dailyData.map((day) => (
                  <Cell key={day.date} fill={day.fill} />
                ))}
                <LabelList
                  dataKey="revenueCents"
                  position="top"
                  formatter={(value: unknown) =>
                    typeof value === "number" && value ? formatBRL(value) : ""
                  }
                  style={{ fill: "#e2e8f0", fontSize: 12, fontWeight: 700 }}
                />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          {!hasSales && (
            <p className="mt-2 text-sm text-muted-foreground">
              Nenhuma venda nos últimos 30 dias — o primeiro PIX confirmado aparece aqui.
            </p>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="glass-panel border-amber-400/20">
          <CardHeader>
            <CardTitle className="text-base">Vendas por horário — últimos 30 dias</CardTitle>
          </CardHeader>
          <CardContent>
            <ResponsiveContainer width="100%" height={180}>
              <BarChart data={report.hourlySeries} margin={{ top: 20, right: 8, bottom: 0, left: -16 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis
                  dataKey="hour"
                  tick={{ fill: "#9BA8AB", fontSize: 10 }}
                  tickLine={false}
                  axisLine={{ stroke: "rgba(255,255,255,0.1)" }}
                  tickFormatter={(hour: number) => formatHour(hour)}
                  interval={2}
                />
                <YAxis
                  tick={{ fill: "#9BA8AB", fontSize: 10 }}
                  tickLine={false}
                  axisLine={false}
                  ticks={countAxisTicks(maxHourlySales)}
                  domain={[0, Math.max(maxHourlySales + 0.5, 1)]}
                  allowDecimals={false}
                />
                <ReTooltip
                  content={<SalesTooltip />}
                  labelFormatter={(label) => formatPeakHour(Number(label))}
                />
                <Bar dataKey="sales" name="sales" radius={[4, 4, 0, 0]} barSize={12} animationDuration={700}>
                  <LabelList
                    dataKey="sales"
                    position="top"
                    formatter={(value: unknown) =>
                      typeof value === "number" && value ? String(value) : ""
                    }
                    style={{ fill: "#e2e8f0", fontSize: 11, fontWeight: 700 }}
                  />
                  {report.hourlySeries.map((bucket) => (
                    <Cell
                      key={bucket.hour}
                      fill={
                        report.peakHour && bucket.hour === report.peakHour.hour
                          ? "#f59e0b"
                          : bucket.sales > 0
                            ? "#f59e0b99"
                            : "rgba(255,255,255,0.08)"
                      }
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
            <p className="mt-2 text-xs text-muted-foreground">
              A barra âmbar é o horário de pico. Passe o mouse para ver as vendas de cada hora.
            </p>
          </CardContent>
        </Card>

        <Card className="glass-panel border-emerald-400/20">
          <CardHeader>
            <CardTitle className="text-base">Últimas vendas</CardTitle>
          </CardHeader>
          <CardContent>
            {report.recentSales.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">
                Nenhuma venda ainda. Quando o primeiro cliente pagar o PIX, a venda aparece
                aqui com o plano, o valor, a hora e o código de resgate.
              </p>
            ) : (
              <ul className="divide-y divide-white/5">
                {report.recentSales.map((sale) => {
                  // Código regenerado nesta sessão vale sobre o do relatório.
                  const displayCode =
                    (sale.passId ? newCodeByPassId[sale.passId] : undefined) ??
                    sale.rescueCode;
                  const formattedCode = displayCode ? formatRescueCode(displayCode) : null;
                  return (
                    <li
                      key={`${sale.paidAt}-${sale.amountCents}`}
                      className="flex items-center justify-between gap-2 py-2 text-sm"
                    >
                      <span>
                        <span className="font-medium">{sale.planName ?? "Plano"}</span>{" "}
                        <span className="text-muted-foreground">
                          ·{" "}
                          {new Date(sale.paidAt).toLocaleString("pt-BR", {
                            day: "2-digit",
                            month: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                        {formattedCode ? (
                          <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                            Código de resgate:{" "}
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 font-mono font-bold text-foreground underline"
                              title="Copiar código de resgate"
                              onClick={async () => {
                                const code = formattedCode;
                                try {
                                  await navigator.clipboard.writeText(code);
                                } catch {
                                  // Sem clipboard: o código já está visível para digitar.
                                }
                                setCopiedRescueCode(code);
                                window.setTimeout(() => setCopiedRescueCode(null), 2000);
                              }}
                            >
                              <Copy className="size-3" />
                              {formattedCode}
                            </button>
                            {copiedRescueCode === formattedCode ? (
                              <span className="text-emerald-300">Copiado!</span>
                            ) : null}
                            {sale.passId ? (
                              <button
                                type="button"
                                className="underline"
                                disabled={regeneratingPassId === sale.passId}
                                title="Gerar um novo código — o atual para de valer"
                                onClick={() => void regenerateCode(sale.passId as string)}
                              >
                                {regeneratingPassId === sale.passId
                                  ? "Gerando…"
                                  : "gerar novo código"}
                              </button>
                            ) : null}
                          </span>
                        ) : null}
                      </span>
                      <span className="font-display font-bold text-emerald-300">
                        {formatBRL(sale.amountCents)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card className="glass-panel border-rose-400/20">
          <CardHeader>
            <CardTitle className="text-base">Estornos</CardTitle>
          </CardHeader>
          <CardContent>
            {report.recentRefunds.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">
                Nenhum estorno nos últimos 30 dias.
              </p>
            ) : (
              <>
                <p className="text-sm text-muted-foreground">
                  {report.refunds30d} {report.refunds30d === 1 ? "estorno" : "estornos"} nos
                  últimos 30 dias · {formatBRL(report.refunds30dCents)} devolvido
                  {report.refunds30d === 1 ? "" : "s"}. O acesso do cliente é revogado no
                  estorno.
                </p>
                <ul className="mt-2 divide-y divide-white/5">
                  {report.recentRefunds.map((refund) => (
                    <li
                      key={`${refund.refundedAt}-${refund.passId ?? ""}`}
                      className="flex items-center justify-between gap-2 py-2 text-sm"
                    >
                      <span>
                        <span className="font-medium">{refund.planName ?? "Plano"}</span>{" "}
                        <span className="text-muted-foreground">
                          ·{" "}
                          {new Date(refund.refundedAt).toLocaleString("pt-BR", {
                            day: "2-digit",
                            month: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </span>
                      <span className="font-display font-bold text-rose-300">
                        −{formatBRL(refund.amountCents)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <Card className="glass-panel border-emerald-400/20">
        <CardHeader>
          <CardTitle className="text-base">Conferir um pagamento</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            O cliente disse que pagou e nada liberou? Cole o código da cobrança (o txid, que
            aparece no comprovante e no QR) e toque em conferir — o sistema verifica na conta
            do estabelecimento e dá baixa se o pagamento existir.
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <Input
              value={checkTxid}
              onChange={(event) => setCheckTxid(event.target.value)}
              placeholder="Código da cobrança (txid)"
              className="font-mono"
            />
            <Button
              type="button"
              onClick={() => void runCheckPayment()}
              disabled={checking || !checkTxid.trim()}
            >
              {checking ? "Conferindo…" : "Conferir pagamento"}
            </Button>
          </div>
          {checkResult ? (
            <p
              className={
                checkResult.status === "paid"
                  ? "mt-3 text-sm text-emerald-300"
                  : checkResult.status === "pending"
                    ? "mt-3 text-sm text-amber-300"
                    : "mt-3 text-sm text-red-300"
              }
            >
              {checkResult.message}
            </p>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
