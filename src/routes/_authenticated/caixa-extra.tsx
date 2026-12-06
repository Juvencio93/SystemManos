import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Banknote } from "lucide-react";

import { PageHeader } from "@/components/app/page-header";
import { CaixaExtraConfig } from "@/components/app/caixa-extra-config";
import { CaixaExtraReport } from "@/components/app/caixa-extra-report";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAccess } from "@/hooks/use-access";
import { listCaixaExtraOverview } from "@/lib/caixa-extra.functions";
import type { CaixaExtraOverviewRow } from "@/lib/caixa-extra-overview";

export const Route = createFileRoute("/_authenticated/caixa-extra")({
  head: () => ({
    meta: [
      { title: "Caixa Extra | Manos Tech" },
      {
        name: "description",
        content: "Venda de Wi-Fi por tempo via PIX: recebimento, planos e renda extra por unidade.",
      },
    ],
  }),
  component: CaixaExtraPage,
});

function formatBRL(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function pspLabel(provider: CaixaExtraOverviewRow["pspProvider"]) {
  if (provider === "asaas") return "Asaas";
  if (provider === "mercadopago") return "Mercado Pago";
  if (provider === "efi") return "EFI Bank";
  if (provider === "lynxpix") return "LynxPix";
  return "Não configurado";
}

function pspStatusLabel(status: CaixaExtraOverviewRow["pspStatus"]) {
  if (status === "active") return "Ativo";
  if (status === "pending") return "Pendente";
  if (status === "error") return "Erro na validação";
  if (status === "disabled") return "Desativado";
  return "Não configurado";
}

function pspStatusClass(status: CaixaExtraOverviewRow["pspStatus"]) {
  if (status === "active") return "border-emerald-400/40 text-emerald-300";
  if (status === "pending") return "border-amber-400/40 text-amber-300";
  if (status === "error") return "border-red-400/40 text-red-300";
  return "";
}

function CaixaExtraPage() {
  const { data: access } = useAccess();
  const fetchOverview = useServerFn(listCaixaExtraOverview);
  const overviewQuery = useQuery({
    queryKey: ["caixa-extra-overview"],
    queryFn: () => fetchOverview(),
    enabled: Boolean(access?.role),
    retry: false,
  });

  const role = access?.role ?? null;
  const overview = overviewQuery.data;
  const rows = overview?.rows ?? [];
  const totals = overview?.totals;
  const migrationRequired = Boolean(overview?.migrationRequired);

  return (
    <div>
      <PageHeader
        title={<span className="font-display font-black tracking-tight">Caixa Extra</span>}
        subtitle={
          <span className="text-base opacity-80">
            Venda de Wi-Fi por tempo via PIX — o dinheiro cai direto na conta do estabelecimento,
            sem transformar o comprador em lead.
          </span>
        }
      />

      <div className="space-y-6">
        {overviewQuery.isLoading && (
          <p className="text-sm text-muted-foreground">Carregando visão geral...</p>
        )}
        {overviewQuery.isError && (
          <Card className="glass-panel border-red-400/30">
            <CardContent className="py-6 text-sm text-red-300">
              Não foi possível carregar o Caixa Extra. Tente recarregar a página.
            </CardContent>
          </Card>
        )}
        {migrationRequired && (
          <Card className="glass-panel border-amber-300/25">
            <CardContent className="py-6 text-sm">
              A tabela do Caixa Extra ainda não existe no banco. Aplique a migration{" "}
              <code>20261205120000_caixa_extra_foundation.sql</code> no SQL Editor do Supabase para
              liberar esta tela.
            </CardContent>
          </Card>
        )}

        {role === "adm" &&
          !overviewQuery.isLoading &&
          !overviewQuery.isError &&
          !migrationRequired && (
            <Card className="glass-panel border-primary/20">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-base">
                  <Banknote className="size-4 text-primary" /> Visão geral — quem está cobrando e
                  quem está ganhando renda extra
                </CardTitle>
              </CardHeader>
              <CardContent>
                {rows.length === 0 ? (
                  <p className="py-4 text-center text-sm text-muted-foreground">
                    Nenhuma unidade cadastrada ainda. Cadastre uma empresa (com a sede) ou uma
                    filial para liberar o Caixa Extra.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Empresa</TableHead>
                          <TableHead>Unidade</TableHead>
                          <TableHead>Tipo</TableHead>
                          <TableHead>Recebimento Pix</TableHead>
                          <TableHead className="text-right">Planos ativos</TableHead>
                          <TableHead className="text-right">Passes pagos</TableHead>
                          <TableHead className="text-right">Hoje</TableHead>
                          <TableHead className="text-right">7 dias</TableHead>
                          <TableHead className="text-right">30 dias</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {rows.map((row) => (
                          <TableRow key={row.branchId}>
                            <TableCell className="font-medium">{row.companyName}</TableCell>
                            <TableCell>{row.branchName}</TableCell>
                            <TableCell>
                              <Badge variant="outline">
                                {row.isHeadquarters ? "Sede" : "Filial"}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <span className="flex flex-wrap items-center gap-2">
                                {pspLabel(row.pspProvider)}
                                <Badge variant="outline" className={pspStatusClass(row.pspStatus)}>
                                  {pspStatusLabel(row.pspStatus)}
                                </Badge>
                              </span>
                            </TableCell>
                            <TableCell className="text-right">{row.activePlans}</TableCell>
                            <TableCell className="text-right">{row.paidPasses}</TableCell>
                            <TableCell className="text-right">
                              {formatBRL(row.revenueTodayCents)}
                            </TableCell>
                            <TableCell className="text-right">
                              {formatBRL(row.revenue7dCents)}
                            </TableCell>
                            <TableCell className="text-right">
                              {formatBRL(row.revenue30dCents)}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                      {totals && (
                        <TableFooter>
                          <TableRow>
                            <TableCell colSpan={4} className="font-semibold">
                              Total ({rows.length} {rows.length === 1 ? "unidade" : "unidades"})
                            </TableCell>
                            <TableCell className="text-right font-semibold">
                              {totals.activePlans}
                            </TableCell>
                            <TableCell className="text-right font-semibold">
                              {totals.paidPasses}
                            </TableCell>
                            <TableCell className="text-right font-semibold">
                              {formatBRL(totals.revenueTodayCents)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">
                              {formatBRL(totals.revenue7dCents)}
                            </TableCell>
                            <TableCell className="text-right font-semibold">
                              {formatBRL(totals.revenue30dCents)}
                            </TableCell>
                          </TableRow>
                        </TableFooter>
                      )}
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>
          )}

        {!overviewQuery.isLoading &&
          !overviewQuery.isError &&
          !migrationRequired &&
          rows.length === 0 &&
          role !== "adm" && (
            <Card className="glass-panel">
              <CardContent className="py-12 text-center text-sm text-muted-foreground">
                Nenhuma unidade no seu acesso para configurar o Caixa Extra. Peça ao ADM para
                cadastrar a empresa/filial no seu acesso.
              </CardContent>
            </Card>
          )}

        {rows.map((row) => (
          <section key={row.branchId} aria-label={`${row.companyName} — ${row.branchName}`}>
            <h2 className="mb-3 text-base font-semibold">
              {row.companyName} — {row.branchName}
              {row.isHeadquarters ? " (Sede)" : ""}
            </h2>
            <div className="space-y-4">
              <CaixaExtraReport branchId={row.branchId} />
              <CaixaExtraConfig
                kind="branch"
                targetId={row.branchId}
                unitName={`${row.companyName} — ${row.branchName}${row.isHeadquarters ? " (Sede)" : ""}`}
              />
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
