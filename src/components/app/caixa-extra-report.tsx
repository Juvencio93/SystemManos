/**
 * Caixa Extra — relatório de vendas por filial.
 *
 * O cliente olha e vê na hora quanto o Wi-Fi vendeu: números grandes,
 * gráficos animados (Recharts, mesmo padrão do dashboard do cliente) com
 * o valor aparecendo ao passar o mouse, horário de pico em destaque e as
 * últimas vendas. Cores vivas: verde para o dinheiro, âmbar para o pico.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Banknote, Clock3, Copy, TrendingUp } from "lucide-react";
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

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { listCaixaExtraSalesReport } from "@/lib/caixa-extra.functions";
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
  const fetchReport = useServerFn(listCaixaExtraSalesReport);
  const reportQuery = useQuery({
    queryKey: ["caixa-extra-sales-report", branchId],
    queryFn: () => fetchReport({ data: { branchId } }),
    retry: false,
  });

  const report = reportQuery.data?.report;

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
                {report.recentSales.map((sale) => (
                  <li key={`${sale.paidAt}-${sale.amountCents}`} className="flex items-center justify-between gap-2 py-2 text-sm">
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
                      {sale.rescueCode ? (
                        <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                          Código de resgate:{" "}
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 font-mono font-bold text-foreground underline"
                            title="Copiar código de resgate"
                            onClick={async () => {
                              const code = formatRescueCode(sale.rescueCode);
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
                            {formatRescueCode(sale.rescueCode)}
                          </button>
                          {copiedRescueCode === formatRescueCode(sale.rescueCode) ? (
                            <span className="text-emerald-300">Copiado!</span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                    <span className="font-display font-bold text-emerald-300">
                      {formatBRL(sale.amountCents)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
