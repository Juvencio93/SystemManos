import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  Copy,
  Handshake,
  Pencil,
  Plus,
  ShieldCheck,
  Store,
  Trash2,
  Users,
  Wallet,
  Wifi,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

import { PageHeader } from "@/components/app/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { supabase } from "@/integrations/supabase/client";
import { useAccess } from "@/hooks/use-access";
import { getCompanyDisplayName } from "@/lib/name-utils";
import { useServerFn } from "@tanstack/react-start";
import { getOrCreateResellerCreditPix, getResellerCreditPricing } from "@/lib/reseller-credit-pix.functions";
import { grantResellerCredits } from "@/lib/reseller-credit-manual.functions";
import { listResellerClientKits } from "@/lib/reseller-client-kit.functions";
import {
  listUnifiControllers,
  testUnifiController,
  type TestUnifiControllerResult,
  type UnifiControllerSummary,
} from "@/lib/unifi-controllers.functions";
import { UnifiControllerDialog } from "@/components/app/unifi-controller-dialog";
import {
  ClientKitDownload,
  ResellerClientKitDialog,
  type ClientKitResult,
} from "@/components/app/reseller-client-kit-dialog";
import { createResellerLogin, deleteReseller } from "@/lib/reseller-access.functions";
import type { Database } from "@/integrations/supabase/types";
import { billingStatusLabel } from "@/lib/reseller-billing.constants";
import { getResellerClientWallet, renewCompanyNow } from "@/lib/reseller-billing.functions";
import {
  clearResellerBrandLogo,
  finalizeResellerBrandLogoUpload,
  getResellerBrand,
  updateResellerBrand,
} from "@/lib/reseller-brand.functions";
import { MAX_BRAND_LOGO_BYTES } from "@/lib/campaign-upload-validation";
import { removeReplacedAsset } from "@/lib/storage-cleanup";
import { extractStoragePath } from "@/lib/storage-path";

export const Route = createFileRoute("/_authenticated/revendas")({
  head: () => ({ meta: [{ title: "Revendas | Manos Tech" }] }),
  component: ResellersPage,
});

type ResellerForm = {
  name: string;
  document: string;
  contact_email: string;
  contact_phone: string;
  status: "ativa" | "suspensa";
  notes: string;
  initialCredits: string;
  loginPassword: string;
  /** Nome da marca (white-label, Bloco 2) — só vale após a migration. */
  brand_name: string;
};
const emptyForm: ResellerForm = {
  name: "",
  document: "",
  contact_email: "",
  contact_phone: "",
  status: "ativa",
  notes: "",
  initialCredits: "0",
  loginPassword: "",
  brand_name: "",
};

/** Erro amigável quando a coluna brand_name ainda não existe (pré-migration). */
function friendlyBrandError(error: { message?: string | null }): Error {
  if ((error.message ?? "").toLowerCase().includes("brand_name")) {
    return new Error(
      "A marca da revenda ainda não está disponível — aplique a migration do Bloco 2 primeiro.",
    );
  }
  return error instanceof Error
    ? error
    : new Error(error.message ?? "Não foi possível salvar a revenda.");
}
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

export function ResellersPage() {
  const { data: access } = useAccess();
  const queryClient = useQueryClient();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ResellerForm>(emptyForm);
  const [companyToLink, setCompanyToLink] = useState<Record<string, string>>({});
  const [creditDialogReseller, setCreditDialogReseller] = useState<any | null>(null);
  const [creditQuantity, setCreditQuantity] = useState("1");
  const [pixDialogReseller, setPixDialogReseller] = useState<any | null>(null);
  const [originFilter, setOriginFilter] = useState("todas");
  const [pixData, setPixData] = useState<{
    qrCode: string | null;
    copyPaste: string | null;
    totalAmount: number;
    dueDate: string;
  } | null>(null);
  const generateCreditPix = useServerFn(getOrCreateResellerCreditPix);
  const getPricing = useServerFn(getResellerCreditPricing);
  const grantCreditsFn = useServerFn(grantResellerCredits);
  const listKits = useServerFn(listResellerClientKits);
  const listControllers = useServerFn(listUnifiControllers);
  const testControllerFn = useServerFn(testUnifiController);
  const [controllerDialogReseller, setControllerDialogReseller] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [controllerTestResults, setControllerTestResults] = useState<
    Record<string, TestUnifiControllerResult>
  >({});
  const [testingControllerId, setTestingControllerId] = useState<string | null>(null);
  const [clientKitDialog, setClientKitDialog] = useState<{
    reseller: { id: string; name: string };
    kitOnlyCompany?: { id: string; name: string } | null;
  } | null>(null);
  const createLogin = useServerFn(createResellerLogin);
  const removeReseller = useServerFn(deleteReseller);
  const isAdm = access?.role === "adm";
  const isReseller = access?.role === "revenda";

  const controllers = useQuery({
    queryKey: ["unifi-controllers"],
    queryFn: () => listControllers(),
    enabled: isAdm || isReseller,
  });

  const resellers = useQuery({
    queryKey: ["resellers"],
    queryFn: async () => {
      const { data, error } = await supabase.from("resellers").select("*").order("name");
      if (error) throw error;
      return data;
    },
    enabled: isAdm || isReseller,
    select: (data) =>
      isReseller ? data.filter((reseller) => reseller.user_id === access?.userId) : data,
  });
  const companies = useQuery({
    queryKey: ["reseller-companies"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("companies")
        .select(
          "id, name, trade_name, slug, monthly_price, reseller_id, status, blocked, billing_blocked, branches(id, active, is_headquarters)",
        )
        .order("name");
      if (error) throw error;
      return data;
    },
    enabled: isAdm || isReseller,
  });
  const creditLots = useQuery({
    queryKey: ["reseller-credit-lots"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reseller_credit_lots")
        .select("reseller_id, remaining_quantity, expires_at")
        .order("expires_at");
      if (error) throw error;
      return data;
    },
    enabled: isAdm || isReseller,
  });
  const creditAllocations = useQuery({
    queryKey: ["reseller-credit-allocations"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("reseller_credit_allocations")
        .select("reseller_id, unit_id, expires_at");
      if (error) throw error;
      return data;
    },
    enabled: isAdm || isReseller,
  });
  // Kits já gerados (para o botão "Baixar kit" no card da empresa).
  const clientKits = useQuery({
    queryKey: ["reseller-client-kits"],
    queryFn: () => listKits(),
    enabled: isAdm || isReseller,
  });
  // Tabela de atacado: preço do crédito, visível SOMENTE aqui dentro do painel.
  const pricing = useQuery({
    queryKey: ["reseller-credit-pricing"],
    queryFn: () => getPricing(),
    enabled: isAdm || isReseller,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["resellers"] }),
      queryClient.invalidateQueries({ queryKey: ["reseller-companies"] }),
      queryClient.invalidateQueries({ queryKey: ["reseller-credit-lots"] }),
      queryClient.invalidateQueries({ queryKey: ["reseller-credit-allocations"] }),
      queryClient.invalidateQueries({ queryKey: ["reseller-client-kits"] }),
      queryClient.invalidateQueries({ queryKey: ["unifi-controllers"] }),
    ]);

  /** "Testar Conexão" de um controller já salvo (login + versão). */
  const testController = async (controllerId: string) => {
    setTestingControllerId(controllerId);
    try {
      const result = await testControllerFn({ data: { controllerId } });
      setControllerTestResults((current) => ({ ...current, [controllerId]: result }));
    } catch (err) {
      setControllerTestResults((current) => ({
        ...current,
        [controllerId]: {
          ok: false,
          version: null,
          isUnifiOs: null,
          error: err instanceof Error ? err.message : "Não foi possível testar.",
        },
      }));
    } finally {
      setTestingControllerId(null);
    }
  };

  const saveReseller = useMutation({
    mutationFn: async () => {
      const name = form.name.trim();
      const contactEmail = form.contact_email.trim();
      // Payload tipado como Insert da tabela: o .update/.insert do cliente
      // tipado aceita (o Insert exige `name`, que o Update deixa opcional —
      // o inverso não compilaria no .insert).
      const payload: Database["public"]["Tables"]["resellers"]["Insert"] = {
        name,
        document: form.document.trim() || null,
        contact_email: contactEmail || null,
        contact_phone: form.contact_phone.trim() || null,
        status: form.status,
        notes: form.notes.trim() || null,
      };
      // White-label (Bloco 2): a chave só entra no payload quando há nome —
      // pré-migration, a coluna não existe e o PostgREST rejeitaria o save.
      const brandName = form.brand_name.trim();
      if (brandName) payload.brand_name = brandName;
      if (!name) throw new Error("Informe o nome da revenda.");
      if (editingId) {
        const { error } = await supabase.from("resellers").update(payload).eq("id", editingId);
        if (error) throw friendlyBrandError(error);
        return { resellerId: editingId };
      }
      const initialCredits = Number(form.initialCredits || 0);
      if (!Number.isInteger(initialCredits) || initialCredits < 0)
        throw new Error("Informe uma quantidade inteira de créditos.");
      const { data: reseller, error } = await supabase
        .from("resellers")
        .insert(payload)
        .select("id")
        .single();
      if (error) throw friendlyBrandError(error);
      if (!contactEmail)
        throw new Error("Informe o e-mail que será usado no login da revenda.");
      if (!form.loginPassword) throw new Error("Defina a senha inicial da revenda.");
      if (form.loginPassword.length < 8) throw new Error("A senha deve ter ao menos 8 caracteres.");
      if (initialCredits > 0) {
        // Lote manual com trilha de auditoria (reseller.credit_grant).
        await grantCreditsFn({
          data: {
            resellerId: reseller.id,
            quantity: initialCredits,
            reference: "Créditos iniciais cadastrados pelo ADM",
          },
        });
      }
      await createLogin({
        data: {
          resellerId: reseller.id,
          email: contactEmail,
          password: form.loginPassword,
        },
      });
      return { resellerId: reseller.id };
    },
    onSuccess: async () => {
      await refresh();
      toast.success(editingId ? "Revenda atualizada." : "Revenda cadastrada.");
      setDialogOpen(false);
      setEditingId(null);
      setForm(emptyForm);
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível salvar a revenda."),
  });
  const removeResellerMutation = useMutation({
    mutationFn: async (reseller: { id: string; name: string }) => {
      if (
        !window.confirm(
          `Excluir a revenda ${reseller.name}? Os créditos e vínculos serão removidos; as Matrizes permanecerão no sistema.`,
        )
      )
        return;
      return removeReseller({ data: { resellerId: reseller.id } });
    },
    onSuccess: async (result) => {
      if (!result) return;
      await refresh();
      toast.success("Revenda excluída. O login dela não tem mais acesso ao sistema.");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível excluir a revenda."),
  });
  const linkCompany = useMutation({
    mutationFn: async ({ resellerId, companyId }: { resellerId: string; companyId: string }) => {
      const { error } = await supabase
        .from("companies")
        .update({ reseller_id: resellerId })
        .eq("id", companyId);
      if (error) throw error;
      const { error: branchesError } = await supabase
        .from("branches")
        .update({ reseller_id: resellerId })
        .eq("company_id", companyId);
      if (branchesError) throw branchesError;
      const { data, error: coverageError } = await supabase.rpc(
        "reseller_refresh_credit_coverage",
        {
          p_reseller_id: resellerId,
        },
      );
      if (coverageError) throw coverageError;
      return data?.[0];
    },
    onSuccess: async (coverage) => {
      await refresh();
      const pending = coverage?.pending_count || 0;
      toast.success(
        pending
          ? `Matriz vinculada. ${pending} unidade(s) aguardam créditos.`
          : "Matriz vinculada e créditos aplicados.",
      );
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível vincular a Matriz."),
  });
  const claimCompany = useMutation({
    mutationFn: async ({ companyId, companyName }: { companyId: string; companyName: string }) => {
      if (!window.confirm('Assumir ' + companyName + ' para o ADM? A Matriz e todas as Filiais sairão da rede da Revenda.')) return false;
      const { error } = await supabase.from("companies").update({ reseller_id: null }).eq("id", companyId);
      if (error) throw error;
      const { error: branchesError } = await supabase
        .from("branches")
        .update({ reseller_id: null })
        .eq("company_id", companyId);
      if (branchesError) throw branchesError;
      return true;
    },
    onSuccess: async (changed) => {
      if (!changed) return;
      await refresh();
      toast.success("Matriz e Filiais assumidas pelo ADM.");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível assumir a rede."),
  });
  const addCredits = useMutation({
    mutationFn: async () => {
      if (!creditDialogReseller) return;
      const quantity = Number(creditQuantity);
      if (!Number.isInteger(quantity) || quantity < 1)
        throw new Error("Informe uma quantidade inteira de créditos.");
      // Lote manual com trilha de auditoria (reseller.credit_grant).
      return grantCreditsFn({
        data: { resellerId: creditDialogReseller.id, quantity },
      });
    },
    onSuccess: async () => {
      await refresh();
      toast.success("Créditos adicionados com validade de 30 dias.");
      setCreditDialogReseller(null);
      setCreditQuantity("1");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível adicionar créditos."),
  });
  const createCreditPix = useMutation({
    mutationFn: async () => {
      if (!pixDialogReseller) throw new Error("Selecione a revenda.");
      const quantity = Number(creditQuantity);
      if (!Number.isInteger(quantity) || quantity < 1)
        throw new Error("Informe uma quantidade inteira de créditos.");
      return generateCreditPix({ data: { resellerId: pixDialogReseller.id, quantity } });
    },
    onSuccess: (result) => {
      setPixData({
        qrCode: result.qrCode,
        copyPaste: result.copyPaste,
        totalAmount: result.totalAmount,
        dueDate: result.dueDate,
      });
      toast.success("PIX gerado. Os créditos entrarão automaticamente após a confirmação.");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível gerar o PIX."),
  });
  const applyCredits = useMutation({
    mutationFn: async (resellerId: string) => {
      const { data, error } = await supabase.rpc("reseller_refresh_credit_coverage", {
        p_reseller_id: resellerId,
      });
      if (error) throw error;
      return data?.[0];
    },
    onSuccess: async (result) => {
      await refresh();
      const allocated = result?.allocated_count || 0;
      const pending = result?.pending_count || 0;
      toast.success(
        pending
          ? `${allocated} crédito(s) aplicado(s). ${pending} unidade(s) ainda aguardam créditos.`
          : allocated
            ? `${allocated} crédito(s) aplicado(s) às unidades ativas.`
            : "Todas as unidades ativas já estão cobertas.",
      );
    },
    onError: (error: Error) =>
      toast.error(error.message || "Não foi possível aplicar os créditos."),
  });

  const openNew = () => {
    setEditingId(null);
    setForm(emptyForm);
    setDialogOpen(true);
  };
  const openEdit = (reseller: any) => {
    setEditingId(reseller.id);
    setForm({
      name: reseller.name || "",
      document: reseller.document || "",
      contact_email: reseller.contact_email || "",
      contact_phone: reseller.contact_phone || "",
      status: reseller.status === "suspensa" ? "suspensa" : "ativa",
      notes: reseller.notes || "",
      initialCredits: "0",
      loginPassword: "",
      brand_name: reseller.brand_name || "",
    });
    setDialogOpen(true);
  };

  if (!isAdm && !isReseller)
    return (
      <Card className="glass-panel mx-auto max-w-xl border-destructive/30">
        <CardHeader>
          <CardTitle>Acesso restrito</CardTitle>
          <CardDescription>Somente o ADM principal pode administrar revendas.</CardDescription>
        </CardHeader>
      </Card>
    );

  const resellerList = resellers.data || [];
  const companyList = companies.data || [];
  const assigned = companyList.filter((company: any) => company.reseller_id);
  const totalUnits = assigned.reduce(
    (total: number, company: any) =>
      total +
      (company.status === "ativa" && !company.blocked && !company.billing_blocked ? 1 : 0) +
      (company.branches?.filter((branch: any) => branch.active && !branch.is_headquarters).length || 0),
    0,
  );
  const unassignedCompanies = companyList.filter((company: any) => !company.reseller_id);
  const visibleResellers = isAdm && originFilter !== "todas"
    ? resellerList.filter((reseller: any) => reseller.id === originFilter)
    : resellerList;
  const availableCredits = (resellerId: string) =>
    (creditLots.data || [])
      .filter(
        (lot) =>
          lot.reseller_id === resellerId &&
          lot.remaining_quantity > 0 &&
          new Date(lot.expires_at) > new Date(),
      )
      .reduce((total, lot) => total + lot.remaining_quantity, 0);
  /** Próximo vencimento entre os lotes válidos (null quando não há crédito ativo). */
  const nextCreditExpiry = (resellerId: string): string | null => {
    const valid = (creditLots.data || []).filter(
      (lot) =>
        lot.reseller_id === resellerId &&
        lot.remaining_quantity > 0 &&
        new Date(lot.expires_at) > new Date(),
    );
    if (valid.length === 0) return null;
    return valid.reduce((earliest, lot) =>
      new Date(lot.expires_at) < new Date(earliest.expires_at) ? lot : earliest,
    ).expires_at;
  };
  const resellerNextExpiry = nextCreditExpiry(access?.resellerId ?? "");
  return (
    <div className="space-y-6">
      <PageHeader
        title={isAdm ? "Revendas" : "Créditos disponíveis"}
        subtitle={
          isAdm
            ? "Cadastre parceiros e acompanhe as Matrizes e Filiais vinculadas a cada rede."
            : "Consulte seu saldo, validade dos créditos e compre novas ativações via PIX."
        }
        action={
          isAdm ? (
            <Button onClick={openNew}>
              <Plus className="mr-2 size-4" />
              Nova revenda
            </Button>
          ) : undefined
        }
      />
      {isReseller &&
      !resellers.isLoading &&
      !companies.isLoading &&
      resellerList.length > 0 &&
      availableCredits(resellerList[0]!.id) === 0 &&
      companyList.filter((company: any) => company.reseller_id === resellerList[0]!.id)
        .length === 0 ? (
        <div
          role="status"
          className="flex flex-col gap-4 rounded-2xl border border-primary/25 bg-primary/10 p-5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div>
            <p className="font-display text-lg font-bold">Bem-vindo ao Portal do Parceiro!</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Adquira seus primeiros créditos via PIX para cadastrar seu primeiro cliente.
            </p>
          </div>
          <Button
            onClick={() => {
              setPixDialogReseller(resellerList[0]);
              setPixData(null);
              setCreditQuantity("1");
            }}
          >
            Comprar créditos via PIX
          </Button>
        </div>
      ) : null}
      <div className="grid gap-4 md:grid-cols-3">
        {isAdm ? <>
          <MetricCard icon={Handshake} label="Revendas cadastradas" value={resellerList.length} />
          <MetricCard icon={Building2} label="Matrizes vinculadas" value={assigned.length} />
          <MetricCard icon={Store} label="Unidades sob revendas" value={totalUnits} />
        </> : <>
          <MetricCard icon={Wallet} label="Créditos disponíveis" value={availableCredits(access?.resellerId ?? "")} />
          <MetricCard
            icon={ShieldCheck}
            label="Validade"
            value={
              resellerNextExpiry
                ? new Date(resellerNextExpiry).toLocaleDateString("pt-BR")
                : "Sem créditos ativos"
            }
          />
          <MetricCard icon={Building2} label="Empresas vinculadas" value={companyList.length} />
        </>}
      </div>
      <Card className="glass-panel border-primary/20">
        <CardHeader>
          <div className="flex items-center gap-3">
            <Wallet className="size-5 text-primary" />
            <div>
              <CardTitle>Tabela de atacado — só para parceiros</CardTitle>
              <CardDescription>
                Este é o valor que você paga à ManosTech por cada crédito. O preço que
                você cobra do seu cliente é você quem define.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {pricing.isLoading ? (
            <p className="text-sm text-muted-foreground">Carregando valores...</p>
          ) : pricing.data ? (
            <div className="space-y-2 text-sm">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-white/10 px-3 py-2.5">
                <span className="font-semibold">1 crédito</span>
                <span className="text-xl font-bold text-primary">
                  {money.format(pricing.data.unitPrice)}
                </span>
              </div>
              <p className="text-muted-foreground">
                {pricing.data.unitDescription} Validade de {pricing.data.validityDays} dias
                após a confirmação do pagamento via PIX.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Não foi possível carregar a tabela de atacado agora. Tente novamente em
              instantes.
            </p>
          )}
        </CardContent>
      </Card>
      {isAdm ? (
        <Card className="glass-panel border-primary/20">
          <CardHeader>
            <div className="flex items-center gap-3">
              <ShieldCheck className="size-5 text-primary" />
              <div>
                <CardTitle>Base da operação de revendas</CardTitle>
                <CardDescription>
                  O ADM cadastra revendas, cria o login e vincula Matrizes.
                </CardDescription>
              </div>
            </div>
          </CardHeader>
        </Card>
      ) : null}
      {isAdm && (
        <div className="flex items-center gap-3">
          <Label htmlFor="reseller-origin-filter" className="whitespace-nowrap text-sm">Filtrar por revenda</Label>
          <Select value={originFilter} onValueChange={setOriginFilter}>
            <SelectTrigger id="reseller-origin-filter" className="max-w-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="todas">Todas as revendas</SelectItem>
              {resellerList.map((reseller: any) => <SelectItem key={reseller.id} value={reseller.id}>{reseller.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}

      {resellers.isLoading || companies.isLoading ? (
        <p className="text-sm text-muted-foreground">Carregando revendas...</p>
      ) : resellerList.length === 0 ? (
        <Card className="glass-panel border-dashed border-primary/30">
          <CardContent className="py-12 text-center">
            <Users className="mx-auto mb-3 size-8 text-primary" />
            <p className="font-semibold">Nenhuma revenda cadastrada.</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {isAdm
                ? "Cadastre a primeira parceira para organizar a rede de clientes dela."
                : "Seu cadastro de revenda ainda não está vinculado corretamente."}
            </p>
            {isAdm && (
              <Button className="mt-4" onClick={openNew}>
                Cadastrar primeira revenda
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {visibleResellers.map((reseller: any) => {
            const resellerCompanies = companyList.filter(
              (company: any) => company.reseller_id === reseller.id,
            );
            const resellerUnits = resellerCompanies.reduce(
              (total: number, company: any) =>
                total +
                (company.status === "ativa" && !company.blocked && !company.billing_blocked ? 1 : 0) +
                (company.branches?.filter((branch: any) => branch.active && !branch.is_headquarters).length || 0),
              0,
            );
            return (
              <Card key={reseller.id} className="glass-panel border-primary/15">
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <CardTitle className="flex items-center gap-2">
                        <Handshake className="size-5 text-primary" />
                        {reseller.name}
                      </CardTitle>
                      <CardDescription className="mt-1">
                        {reseller.contact_email ||
                          reseller.contact_phone ||
                          "Contato não informado"}
                      </CardDescription>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge
                        variant="outline"
                        className={
                          reseller.status === "ativa"
                            ? "border-emerald-500/40 text-emerald-300"
                            : "border-amber-500/40 text-amber-300"
                        }
                      >
                        {reseller.status === "ativa" ? "Ativa" : "Suspensa"}
                      </Badge>
                      {isAdm && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => openEdit(reseller)}
                            aria-label={`Editar ${reseller.name}`}
                          >
                            <Pencil className="size-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-destructive hover:text-destructive"
                            disabled={removeResellerMutation.isPending}
                            onClick={() => removeResellerMutation.mutate(reseller)}
                            aria-label={`Excluir ${reseller.name}`}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid grid-cols-2 gap-3 rounded-xl border border-white/10 bg-black/10 p-3 text-sm sm:grid-cols-3">
                    <div>
                      <p className="text-muted-foreground">Matrizes</p>
                      <p className="text-xl font-bold">{resellerCompanies.length}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Unidades</p>
                      <p className="text-xl font-bold">{resellerUnits}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Créditos</p>
                      <p className="text-xl font-bold text-primary">
                        {availableCredits(reseller.id)}
                      </p>
                    </div>
                  </div>
                  {resellerCompanies.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Nenhuma Matriz vinculada ainda.</p>
                  ) : (
                    <div className="space-y-2">
                      {resellerCompanies.map((company: any) => {
                        const kit: ClientKitResult | undefined = (
                          clientKits.data ?? []
                        ).find((item) => item.companyId === company.id);
                        return (
                          <div
                            key={company.id}
                            className="rounded-lg border border-white/10 px-3 py-2.5 text-sm"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <p className="font-semibold">{getCompanyDisplayName(company)}</p>
                              {isAdm && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 px-2 text-xs text-amber-300 hover:text-amber-200"
                                  onClick={() =>
                                    claimCompany.mutate({
                                      companyId: company.id,
                                      companyName: getCompanyDisplayName(company),
                                    })
                                  }
                                  disabled={claimCompany.isPending}
                                >
                                  Assumir pelo ADM
                                </Button>
                              )}
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">
                              Mensalidade {money.format(Number(company.monthly_price || 0))} ·
                              Matriz e{" "}
                              {company.branches?.filter(
                                (branch: any) => !branch.is_headquarters,
                              ).length || 0}{" "}
                              Filial(is)
                            </p>
                            {kit ? (
                              <div className="mt-3 border-t border-white/10 pt-3">
                                <ClientKitDownload kit={kit} />
                              </div>
                            ) : isReseller ? (
                              <div className="mt-3 border-t border-white/10 pt-3">
                                <p className="text-xs text-muted-foreground">
                                  Nenhum equipamento vinculado ainda. Cadastre o MAC da RB para
                                  gerar o kit de instalação.
                                </p>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="mt-2"
                                  onClick={() =>
                                    setClientKitDialog({
                                      reseller,
                                      kitOnlyCompany: {
                                        id: company.id,
                                        name: getCompanyDisplayName(company),
                                      },
                                    })
                                  }
                                >
                                  Gerar kit
                                </Button>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {/* Carteira de clientes (Bloco 2): ciclo, carência, renovação e extrato. */}
                  <ResellerBillingPanel resellerId={reseller.id} />
                  {/* Controllers UniFi da revenda (Fase 1 do adapter). */}
                  <div className="rounded-lg border border-white/10 px-3 py-2.5 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <p className="flex items-center gap-2 font-semibold">
                        <Wifi className="size-4 text-primary" />
                        Controllers UniFi
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() =>
                          setControllerDialogReseller({ id: reseller.id, name: reseller.name })
                        }
                      >
                        <Plus className="mr-1 size-3" />
                        Novo Controller
                      </Button>
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">
                      O controller na nuvem do provedor — cada empresa cliente vira um site
                      dentro dele.
                    </p>
                    {(controllers.data ?? []).filter((c) => c.resellerId === reseller.id)
                      .length === 0 ? (
                      <p className="mt-2 text-xs text-muted-foreground">
                        Nenhum controller cadastrado ainda.
                      </p>
                    ) : (
                      <div className="mt-2 space-y-2">
                        {(controllers.data ?? [])
                          .filter((c) => c.resellerId === reseller.id)
                          .map((controller) => {
                            const testResult = controllerTestResults[controller.id];
                            return (
                              <div
                                key={controller.id}
                                className="rounded-lg border border-white/10 px-3 py-2"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <p className="font-medium">{controller.name}</p>
                                  <Badge variant="secondary">
                                    {controllerHealthLabel(controller.lastHealthStatus)}
                                  </Badge>
                                </div>
                                <p className="mt-1 break-all font-mono text-xs text-muted-foreground">
                                  {controller.baseUrl}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  {controller.isUnifiOs ? "UniFi OS (UDM)" : "Controller instalado"} ·{" "}
                                  {controller.opUsernameMasked}
                                  {controller.hasProvCredentials
                                    ? " · credencial de provisionamento salva"
                                    : ""}
                                </p>
                                {controller.lastHealthError ? (
                                  <p className="mt-1 text-xs text-destructive">
                                    Último erro: {controller.lastHealthError}
                                  </p>
                                ) : null}
                                <div className="mt-2 flex items-center gap-2">
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    disabled={testingControllerId === controller.id}
                                    onClick={() => testController(controller.id)}
                                  >
                                    {testingControllerId === controller.id
                                      ? "Testando..."
                                      : "Testar Conexão"}
                                  </Button>
                                  {testResult ? (
                                    testResult.ok ? (
                                      <span className="text-xs text-emerald-300">
                                        OK
                                        {testResult.version
                                          ? ` — versão ${testResult.version}`
                                          : ""}
                                      </span>
                                    ) : (
                                      <span className="text-xs text-destructive">
                                        Não conectou: {testResult.error}
                                      </span>
                                    )
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    )}
                  </div>
                  {/* Sua marca (Bloco 2): só o revendedor vê a própria. */}
                  {isReseller ? <ResellerBrandSection resellerId={reseller.id} /> : null}
                  <div className="flex flex-wrap gap-2 border-t border-white/10 pt-4">
                    {isAdm && (
                      <>
                        <Button
                          variant="outline"
                          onClick={() => {
                            setCreditDialogReseller(reseller);
                            setCreditQuantity("1");
                          }}
                        >
                          Adicionar créditos
                        </Button>
                        <Button
                          variant="outline"
                          disabled={applyCredits.isPending || reseller.status !== "ativa"}
                          onClick={() => applyCredits.mutate(reseller.id)}
                        >
                          Aplicar créditos
                        </Button>
                      </>
                    )}
                    {isReseller && (
                      <>
                        <Button
                          onClick={() => {
                            setPixDialogReseller(reseller);
                            setPixData(null);
                            setCreditQuantity("1");
                          }}
                        >
                          Comprar créditos via PIX
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() =>
                            setClientKitDialog({ reseller, kitOnlyCompany: null })
                          }
                        >
                          <Plus className="mr-2 size-4" />
                          Nova Empresa Cliente
                        </Button>
                      </>
                    )}
                  </div>
                  {isAdm && (
                    <div className="flex gap-2">
                      <Select
                        value={companyToLink[reseller.id] || ""}
                        onValueChange={(value) =>
                          setCompanyToLink((current) => ({ ...current, [reseller.id]: value }))
                        }
                      >
                        <SelectTrigger className="flex-1">
                          <SelectValue placeholder="Vincular uma Matriz disponível" />
                        </SelectTrigger>
                        <SelectContent>
                          {unassignedCompanies.map((company: any) => (
                            <SelectItem key={company.id} value={company.id}>
                              {getCompanyDisplayName(company)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        disabled={!companyToLink[reseller.id] || linkCompany.isPending}
                        onClick={() =>
                          linkCompany.mutate({
                            resellerId: reseller.id,
                            companyId: companyToLink[reseller.id] ?? "",
                          })
                        }
                      >
                        Vincular
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editingId ? "Editar revenda" : "Cadastrar revenda"}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4 py-2">
            <Field label="Nome da revenda *">
              <Input
                value={form.name}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="Ex.: Revenda Ana"
              />
            </Field>
            <Field label="Nome da marca (white-label)">
              <Input
                value={form.brand_name}
                maxLength={80}
                onChange={(event) => setForm({ ...form, brand_name: event.target.value })}
                placeholder="Ex.: Alpha Wi-Fi"
              />
              <p className="text-xs text-muted-foreground">
                Aparece como “Fornecido por [marca]” no Wi-Fi dos clientes e no topo do painel
                da revenda. Deixe em branco para seguir como Manos Tech.
              </p>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="CPF ou CNPJ">
                <Input
                  value={form.document}
                  onChange={(event) => setForm({ ...form, document: event.target.value })}
                />
              </Field>
              <Field label="Telefone">
                <Input
                  value={form.contact_phone}
                  onChange={(event) => setForm({ ...form, contact_phone: event.target.value })}
                />
              </Field>
            </div>
            <Field label={editingId ? "E-mail" : "E-mail de contato e login *"}>
              <Input
                type="email"
                value={form.contact_email}
                onChange={(event) => setForm({ ...form, contact_email: event.target.value })}
              />
            </Field>
            {!editingId && (
              <Field label="Senha inicial de acesso *">
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={form.loginPassword}
                  onChange={(event) => setForm({ ...form, loginPassword: event.target.value })}
                  placeholder="Mínimo de 8 caracteres"
                />
                <p className="text-xs text-muted-foreground">
                  O login da revenda será criado automaticamente com este e-mail e senha.
                </p>
              </Field>
            )}
            <Field label="Situação">
              <Select
                value={form.status}
                onValueChange={(value: "ativa" | "suspensa") => setForm({ ...form, status: value })}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ativa">Ativa</SelectItem>
                  <SelectItem value="suspensa">Suspensa</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            {!editingId && (
              <Field label="Créditos iniciais">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  value={form.initialCredits}
                  onChange={(event) => setForm({ ...form, initialCredits: event.target.value })}
                />
                <p className="text-xs text-muted-foreground">
                  Cada crédito vale uma unidade ativa por 30 dias. A compra por PIX aparecerá no
                  painel da própria revenda.
                </p>
              </Field>
            )}
            <Field label="Observações">
              <Textarea
                value={form.notes}
                onChange={(event) => setForm({ ...form, notes: event.target.value })}
                placeholder="Informações internas sobre a parceria"
              />
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)}>
              Cancelar
            </Button>
            <Button disabled={saveReseller.isPending} onClick={() => saveReseller.mutate()}>
              {saveReseller.isPending ? "Salvando..." : "Salvar revenda"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(creditDialogReseller)}
        onOpenChange={(open) => !open && setCreditDialogReseller(null)}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Adicionar créditos</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3 py-2">
            <p className="text-sm text-muted-foreground">
              Revenda:{" "}
              <span className="font-semibold text-foreground">{creditDialogReseller?.name}</span>
            </p>
            <Field label="Quantidade de créditos *">
              <Input
                type="number"
                min="1"
                step="1"
                value={creditQuantity}
                onChange={(event) => setCreditQuantity(event.target.value)}
              />
            </Field>
            <p className="text-xs text-muted-foreground">
              Cada crédito cobre uma Matriz ou Filial ativa por 30 dias. A revenda também
              pode comprar créditos sozinha via PIX, no próprio painel dela.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreditDialogReseller(null)}>
              Cancelar
            </Button>
            <Button disabled={addCredits.isPending} onClick={() => addCredits.mutate()}>
              {addCredits.isPending ? "Adicionando..." : "Adicionar créditos"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(pixDialogReseller)}
        onOpenChange={(open) => {
          if (!open) {
            setPixDialogReseller(null);
            setPixData(null);
            setCreditQuantity("1");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Comprar créditos via PIX</DialogTitle>
          </DialogHeader>
          {!pixData ? (
            <div className="grid gap-3 py-2">
              <p className="text-sm text-muted-foreground">
                Revenda:{" "}
                <span className="font-semibold text-foreground">{pixDialogReseller?.name}</span>
              </p>
              <Field label="Quantidade de créditos *">
                <Input
                  type="number"
                  min="1"
                  step="1"
                  value={creditQuantity}
                  onChange={(event) => setCreditQuantity(event.target.value)}
                />
              </Field>
              <p className="text-sm text-muted-foreground">
                {pricing.data
                  ? `${money.format(Number(creditQuantity || 0) * pricing.data.unitPrice)} · ${money.format(pricing.data.unitPrice)} por crédito · validade de ${pricing.data.validityDays} dias após a confirmação.`
                  : "Carregando valor do crédito..."}
              </p>
            </div>
          ) : (
            <div className="space-y-4 py-2">
              <p className="text-sm text-muted-foreground">
                Valor:{" "}
                <span className="font-semibold text-foreground">
                  {money.format(pixData.totalAmount)}
                </span>{" "}
                · vence em {new Date(`${pixData.dueDate}T12:00:00`).toLocaleDateString("pt-BR")}.
              </p>
              {pixData.qrCode ? (
                <div className="mx-auto w-fit rounded-xl border-4 border-white bg-white p-2">
                  <img
                    src={`data:image/png;base64,${pixData.qrCode}`}
                    alt="QR Code PIX"
                    className="size-48"
                  />
                </div>
              ) : null}
              <div className="flex gap-2">
                <Input readOnly value={pixData.copyPaste || ""} className="font-mono text-xs" />
                <Button
                  size="icon"
                  variant="outline"
                  disabled={!pixData.copyPaste}
                  onClick={() => {
                    navigator.clipboard.writeText(pixData.copyPaste || "");
                    toast.success("Código PIX copiado.");
                  }}
                  aria-label="Copiar código PIX"
                >
                  <Copy className="size-4" />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Após a confirmação do Asaas, os créditos serão incluídos automaticamente e ficarão
                disponíveis por 30 dias.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPixDialogReseller(null)}>
              {pixData ? "Fechar" : "Cancelar"}
            </Button>
            {!pixData && (
              <Button
                disabled={createCreditPix.isPending || !pricing.data}
                onClick={() => createCreditPix.mutate()}
              >
                {createCreditPix.isPending ? "Gerando PIX..." : "Gerar PIX"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ResellerClientKitDialog
        open={Boolean(clientKitDialog)}
        onOpenChange={(next) => {
          if (!next) setClientKitDialog(null);
        }}
        reseller={clientKitDialog?.reseller ?? null}
        availableCredits={
          clientKitDialog ? availableCredits(clientKitDialog.reseller.id) : 0
        }
        kitOnlyCompany={clientKitDialog?.kitOnlyCompany ?? null}
        onDone={() => refresh()}
        onBuyCredits={() => {
          if (!clientKitDialog) return;
          const current = clientKitDialog.reseller;
          setClientKitDialog(null);
          setPixDialogReseller(current);
          setPixData(null);
          setCreditQuantity("1");
        }}
      />

      <UnifiControllerDialog
        open={Boolean(controllerDialogReseller)}
        onOpenChange={(next) => {
          if (!next) setControllerDialogReseller(null);
        }}
        resellers={
          isAdm
            ? (resellers.data ?? []).map((reseller: any) => ({
                id: reseller.id as string,
                name: reseller.name as string,
              }))
            : []
        }
        defaultResellerId={
          controllerDialogReseller?.id ?? access?.resellerId ?? null
        }
        onDone={() =>
          queryClient.invalidateQueries({ queryKey: ["unifi-controllers"] })
        }
      />
    </div>
  );
}

/** Rótulo da saúde do controller (registrada no último check-in). */
function controllerHealthLabel(status: UnifiControllerSummary["lastHealthStatus"]) {
  if (status === "ok") return "Online";
  if (status === "unreachable") return "Sem resposta";
  if (status === "auth_error") return "Falha de login";
  return "Nunca testado";
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-2">
      <Label>{label}</Label>
      {children}
    </div>
  );
}
function MetricCard({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Handshake;
  label: string;
  value: number | string;
}) {
  return (
    <Card className="glass-panel border-primary/10">
      <CardContent className="flex items-center gap-4 p-5">
        <div className="rounded-xl bg-primary/10 p-3">
          <Icon className="size-5 text-primary" />
        </div>
        <div>
          <p className="text-sm text-muted-foreground">{label}</p>
          <p className="text-2xl font-bold">{value}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function billingStatusBadgeClass(status: string): string {
  if (status === "past_due") return "border-amber-500/40 text-amber-300";
  if (status === "suspended") return "border-red-500/40 text-red-300";
  return "border-emerald-500/40 text-emerald-300";
}

/**
 * Carteira de clientes (Bloco 2): por empresa vinculada, o status do
 * ciclo, a próxima renovação, os equipamentos e o botão "Renovar agora"
 * (só carência e suspensa), mais o extrato de créditos (fechado por
 * padrão). Sem a migration aplicada, a seção simplesmente não aparece.
 */
function ResellerBillingPanel({ resellerId }: { resellerId: string }) {
  const queryClient = useQueryClient();
  const getWallet = useServerFn(getResellerClientWallet);
  const renewFn = useServerFn(renewCompanyNow);

  const wallet = useQuery({
    queryKey: ["reseller-wallet", resellerId],
    queryFn: () => getWallet({ data: { resellerId } }),
  });
  const renewMutation = useMutation({
    mutationFn: (companyId: string) => renewFn({ data: { companyId } }),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ["reseller-wallet", resellerId] });
      await queryClient.invalidateQueries({ queryKey: ["reseller-companies"] });
      toast.success(
        result.nextPeriodEnd
          ? `Empresa renovada. Próxima renovação em ${new Date(result.nextPeriodEnd).toLocaleDateString("pt-BR")}.`
          : "Empresa renovada.",
      );
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível renovar."),
  });

  if (wallet.isPending) {
    return <p className="text-sm text-muted-foreground">Carregando carteira de clientes…</p>;
  }
  if (wallet.isError || !wallet.data || !wallet.data.available) return null;
  const data = wallet.data;

  return (
    <div className="space-y-3">
      <div className="rounded-lg border border-white/10 px-3 py-2.5 text-sm">
        <p className="flex items-center gap-2 font-semibold">
          <Wallet className="size-4 text-primary" />
          Carteira de clientes
        </p>
        <p className="mt-1 text-xs text-muted-foreground">
          Cada empresa renova sozinha a cada 30 dias com 1 crédito. Sem crédito, ela entra em
          carência de 5 dias e depois é suspensa — o Wi-Fi dela para de aceitar novos check-ins.
        </p>
        {data.companies.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">Nenhuma empresa cliente ainda.</p>
        ) : (
          <div className="mt-2 space-y-2">
            {data.companies.map((company) => (
              <div key={company.id} className="rounded-lg border border-white/10 px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-medium">{company.tradeName || company.name || "Empresa"}</p>
                  <Badge variant="outline" className={billingStatusBadgeClass(company.billingStatus)}>
                    {billingStatusLabel(company.billingStatus)}
                    {company.billingStatus === "past_due"
                      ? ` — ${company.graceDaysRemaining} dia(s) restante(s)`
                      : ""}
                  </Badge>
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Mensalidade {money.format(company.monthlyPrice)} · {company.units} unidade(s) ·{" "}
                  {company.equipmentCount} equipamento(s) · Ciclo {company.currentCycle}
                </p>
                <p className="text-xs text-muted-foreground">
                  Próxima renovação:{" "}
                  {company.currentPeriodEnd
                    ? new Date(company.currentPeriodEnd).toLocaleDateString("pt-BR")
                    : "—"}
                </p>
                {company.canRenewNow ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-2 h-7 px-2 text-xs"
                    disabled={renewMutation.isPending}
                    onClick={() => renewMutation.mutate(company.id)}
                  >
                    Renovar agora
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <details className="rounded-lg border border-white/10 px-3 py-2.5 text-sm">
        <summary className="cursor-pointer font-semibold">Extrato de créditos</summary>
        {data.statement.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">Nenhum débito registrado ainda.</p>
        ) : (
          <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
            {data.statement.map((entry) => (
              <li key={entry.id} className="flex justify-between gap-2">
                <span>
                  {entry.companyName} — ciclo {entry.cycleNumber}
                </span>
                <span>{new Date(entry.debitedAt).toLocaleDateString("pt-BR")}</span>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}

/**
 * Sua marca (Bloco 2): nome e logo da revenda — o nome aparece como
 * "Fornecido por [marca]" no rodapé do Wi-Fi dos clientes e a marca
 * aparece no topo do próprio painel do revendedor. Upload com o mesmo
 * padrão da logo da plataforma: até 500 KB, bucket `brand-assets`,
 * Cache-Control imutável. Sem a migration, a seção não aparece.
 */
function ResellerBrandSection({ resellerId }: { resellerId: string }) {
  const queryClient = useQueryClient();
  const getBrand = useServerFn(getResellerBrand);
  const updateBrandFn = useServerFn(updateResellerBrand);
  const finalizeLogoFn = useServerFn(finalizeResellerBrandLogoUpload);
  const clearLogoFn = useServerFn(clearResellerBrandLogo);
  // null = ainda não digitou (mostra o nome salvo); string = edição em curso.
  const [brandNameInput, setBrandNameInput] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const brand = useQuery({
    queryKey: ["reseller-brand", resellerId],
    queryFn: () => getBrand({ data: { resellerId } }),
  });

  const saveName = useMutation({
    mutationFn: (brandName: string | null) =>
      updateBrandFn({ data: { resellerId, brandName } }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["reseller-brand", resellerId] });
      await queryClient.invalidateQueries({ queryKey: ["access"] });
      setBrandNameInput(null);
      toast.success("Nome da marca salvo.");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível salvar."),
  });

  const clearLogo = useMutation({
    mutationFn: () => clearLogoFn({ data: { resellerId } }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["reseller-brand", resellerId] });
      await queryClient.invalidateQueries({ queryKey: ["access"] });
      toast.success("Logo da marca removida.");
    },
    onError: (error: Error) => toast.error(error.message || "Não foi possível remover."),
  });

  const handleLogoFile = async (file: File) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      toast.error("Use uma imagem PNG, JPG ou WebP.");
      return;
    }
    if (file.size > MAX_BRAND_LOGO_BYTES) {
      toast.error("A imagem tem mais de 500 KB. Use uma imagem menor.");
      return;
    }
    setUploading(true);
    try {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError || !authData.user) throw new Error("Sessão inválida para enviar a imagem.");
      const path = `logos/${authData.user.id}/${Date.now()}-${file.name.replace(/[^a-zA-Z0-9.]/g, "_")}`;
      const { data: uploadData, error: uploadError } = await supabase.storage
        .from("brand-assets")
        .upload(path, file, {
          cacheControl: "public, max-age=31536000, immutable",
        });
      if (uploadError) throw uploadError;
      const previousLogoUrl = brand.data?.available ? brand.data.brandLogoUrl : null;
      const result = await finalizeLogoFn({
        data: {
          resellerId,
          bucket: "brand-assets",
          objectPath: uploadData.path,
          size: file.size,
          mimeType: file.type as "image/png" | "image/jpeg" | "image/webp",
        },
      });
      const previousPath = extractStoragePath("brand-assets", previousLogoUrl);
      const newPath = extractStoragePath("brand-assets", result.publicUrl);
      if (previousPath && previousPath !== newPath) {
        removeReplacedAsset("brand-assets", previousPath);
      }
      await queryClient.invalidateQueries({ queryKey: ["reseller-brand", resellerId] });
      await queryClient.invalidateQueries({ queryKey: ["access"] });
      toast.success("Logo da marca atualizada.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha ao enviar a logo.");
    } finally {
      setUploading(false);
    }
  };

  if (brand.isPending) {
    return <p className="text-sm text-muted-foreground">Carregando sua marca…</p>;
  }
  if (brand.isError || !brand.data || !brand.data.available) return null;
  const brandData = brand.data;
  const currentName = brandNameInput ?? brandData.brandName ?? "";

  return (
    <div className="rounded-lg border border-white/10 px-3 py-2.5 text-sm">
      <p className="flex items-center gap-2 font-semibold">
        <Store className="size-4 text-primary" />
        Sua marca
      </p>
      <p className="mt-1 text-xs text-muted-foreground">
        O nome aparece como “Fornecido por [sua marca]” no rodapé do Wi-Fi dos seus clientes e
        no topo do seu painel. A logo do cliente continua no topo do portal dele.
      </p>
      <div className="mt-3 space-y-3">
        <div className="grid gap-2">
          <Label htmlFor={`brand-name-${resellerId}`}>Nome da marca</Label>
          <Input
            id={`brand-name-${resellerId}`}
            value={currentName}
            maxLength={80}
            placeholder="Ex.: Alpha Wi-Fi"
            onChange={(event) => setBrandNameInput(event.target.value)}
          />
          <div>
            <Button
              size="sm"
              disabled={saveName.isPending}
              onClick={() => saveName.mutate(currentName.trim() ? currentName.trim() : null)}
            >
              Salvar nome
            </Button>
          </div>
        </div>
        <div className="grid gap-2 border-t border-white/10 pt-3">
          <Label htmlFor={`brand-logo-${resellerId}`}>Logo da marca (até 500 KB)</Label>
          {brandData.brandLogoUrl ? (
            <img
              src={brandData.brandLogoUrl}
              alt="Logo da marca"
              className="h-12 w-12 rounded-md bg-white object-contain p-1"
            />
          ) : null}
          <Input
            id={`brand-logo-${resellerId}`}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            disabled={uploading}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void handleLogoFile(file);
              event.target.value = "";
            }}
          />
          {brandData.brandLogoUrl ? (
            <div>
              <Button
                variant="ghost"
                size="sm"
                disabled={clearLogo.isPending}
                onClick={() => clearLogo.mutate()}
              >
                Remover logo
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

