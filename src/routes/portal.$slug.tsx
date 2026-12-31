import { createFileRoute, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useEffect, useLayoutEffect } from "react";
import {
  CheckCircle2,
  Loader2,
  Radar,
  ShieldCheck,
  Unlock,
  Wifi,
  ExternalLink,
  Instagram,
  Facebook,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { normalizeUrl, isSocialUrl } from "@/lib/url-utils";

import { BannerCarousel } from "@/components/app/banner-carousel";
import { PaidPortalPage } from "@/components/app/paid-portal";
import { PortalCouponBlock } from "@/components/app/portal-coupon-block";
import { PORTAL_SUCCESS_HOLD_SECONDS, shouldHoldPortalSuccess } from "@/lib/portal-coupon";
import { SponsorsCarousel } from "@/components/app/sponsors-carousel";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { countries, defaultCountry } from "@/lib/countries";
import { getPortal, submitPortalLead } from "@/lib/portal.functions";
import { defaultPortalAppearance, type PortalAppearance, type PortalVisualStyle } from "@/lib/campaign-appearance";
import { portalTheme } from "@/lib/portal-theme";
import { portalLayoutFor, portalLayoutMaxWidth } from "@/components/app/portal/portal-layouts";
import { getMarketingPortalSourceSlug } from "@/lib/marketing-portal-demo";
import { nearestScrollTarget } from "@/lib/scroll-into-view";
import {
  PrivacyCenterContactContent,
  PrivacyCenterHowToContent,
  PrivacyCenterMoreContent,
  PrivacyCenterRequestsContent,
  PrivacyPolicyContent,
  TermsOfUseContent,
} from "@/components/legal/legal-contents";
import { LEGAL_DOCUMENTS } from "@/lib/legal-document-versions";


export const Route = createFileRoute("/portal/$slug")({
  // O portal é público e não pode derrubar a página com 500 quando a leitura
  // de configuração falha (Supabase indisponível, variáveis ausentes ou
  // campanha inconsistente). Em qualquer falha devolvemos null, que a rota já
  // trata com a tela "Portal indisponível" — sem vazar detalhe para o visitante.
  loader: async ({ params }) => {
    try {
      return await getPortal({
        data: { slug: getMarketingPortalSourceSlug(params.slug) ?? params.slug },
      });
    } catch (error) {
      console.error("[portal] Falha ao carregar portal:", params.slug, error);
      return null;
    }
  },
  head: ({ loaderData }) => {
    // Caixa Extra: no modo pago o título da aba mostra "Wi-Fi Pago" —
    // a aba dizia "Wi-Fi Grátis" mesmo na tela de compra.
    const isPaid =
      loaderData &&
      "paid" in loaderData &&
      loaderData.paid?.mode === "pago";
    const title = loaderData
      ? `${loaderData.companyName} | ${isPaid ? "Wi-Fi Pago" : "Wi-Fi Grátis"}`
      : "Portal Wi-Fi indisponivel | Manos Tech";
    const description = loaderData
      ? isPaid
        ? `Wi-Fi pago de ${loaderData.companyName}: escolha um plano e pague com PIX. Sem cadastro, sem aplicativo.`
        : `Conecte-se gratuitamente ao Wi-Fi de ${loaderData.companyName}. Cadastro rápido com consentimento LGPD.`
      : "Este portal Wi-Fi não está disponível neste momento.";
    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:type", content: "website" },
        { name: "twitter:card", content: "summary_large_image" },
        ...(loaderData ? [] : [{ name: "robots", content: "noindex" }]),
      ],
      scripts: [
        {
          // Demonstração (autoplay=1): esconde a barra de rolagem do documento
          // ANTES da primeira pintura. A classe via efeito React só chega
          // depois da hidratação — e com o HTML da demonstração em cache
          // (24h), o documento já nasce alto: a barra clássica do Windows
          // (sempre visível) piscava a cada carregamento e a cada reinício
          // do loop. Este script roda no <head>, durante o parse, e a barra
          // nunca aparece. Só age com autoplay=1; o portal real não muda.
          children:
            "if(new URLSearchParams(location.search).get('autoplay')==='1'){document.documentElement.classList.add('demo-no-scrollbar')}",
        },
      ],
    };
  },
  errorComponent: () => <PortalUnavailable />,
  notFoundComponent: () => <PortalUnavailable />,
  component: PortalPage,
});

function PortalShell({
  children,
  maxWidth = "460px",
  appearance = defaultPortalAppearance,
  // Centraliza o conteúdo na vertical: a tela de sucesso é bem mais curta
  // que o formulário — sem isso ela ficava colada no topo com um grande
  // vazio escuro embaixo (o "espaço em preto" depois do envio).
  centerContent = false,
}: {
  children: React.ReactNode;
  maxWidth?: string;
  appearance?: PortalAppearance;
  centerContent?: boolean;
}) {
  const theme = portalTheme(appearance);

  return (
    <div
      // overflow-x-clip (NÃO hidden): o botão Conectar é `max-sm:sticky
      // bottom-2` por desenho — tem que fixar embaixo da tela no celular.
      // overflow hidden/auto no shell vira o contêiner de rolagem do sticky
      // e o botão nunca fixa na viewport. `clip` corta o transbordo
      // horizontal do mesmo jeito, sem criar contêiner de rolagem.
      className={`relative flex min-h-[100svh] flex-col items-center overflow-x-clip text-foreground antialiased ${theme.typography.fontClass} ${theme.typography.shellPadClass} ${theme.typography.shellAlignClass} ${theme.rootClass} ${centerContent ? "justify-center" : ""}`}
      style={theme.rootStyle}
    >
      <div
        className="relative w-full animate-in fade-in slide-in-from-bottom-4 duration-1000"
        style={{ maxWidth }}
      >

        {children}
      </div>
    </div>
  );
}

function PortalUnavailable() {
  return (
    <PortalShell>
      <Card className="glass-panel border-primary/20 rounded-3xl">
        <CardContent className="space-y-3 p-8 text-center">
          <Radar className="mx-auto size-8 text-primary" />
          <h1 className="font-display text-lg font-semibold">Portal indisponivel</h1>
          <p className="text-sm text-muted-foreground">
            Este link de Wi-Fi não está ativo. Fale com a equipe do local para receber o endereço
            correto.
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/">Conhecer a Manos Tech</Link>
          </Button>
        </CardContent>
      </Card>
    </PortalShell>
  );
}

/**
 * Ciclo suspenso (Bloco 2): o visitante vê que o Wi-Fi está suspenso e
 * com quem falar — sem erro técnico e sem formulário que não funcionaria.
 */
function PortalSuspended({ companyName }: { companyName: string }) {
  return (
    <PortalShell>
      <Card className="glass-panel border-primary/20 rounded-3xl">
        <CardContent className="space-y-3 p-8 text-center">
          <Radar className="mx-auto size-8 text-primary" />
          <h1 className="font-display text-lg font-semibold">Wi-Fi temporariamente suspenso</h1>
          <p className="text-sm text-muted-foreground">
            O Wi-Fi de {companyName} está suspenso no momento. Fale com a equipe do
            estabelecimento para mais informações.
          </p>
          <Button asChild variant="outline" size="sm">
            <Link to="/">Conhecer a Manos Tech</Link>
          </Button>
        </CardContent>
      </Card>
    </PortalShell>
  );
}

function detectDevice(userAgent: string) {
  const ua = userAgent.toLowerCase();
  if (ua.includes("android")) return "android";
  if (/iphone|ipad|ipod/.test(ua)) return "ios";
  if (/mobi/.test(ua)) return "mobile";
  return "desktop";
}

function formatBrazilPhone(value: string) {
  const digits = value.replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 2) return digits.length ? `(${digits}` : "";
  if (digits.length <= 7) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

const FieldLabel = ({
  htmlFor,
  children,
  className = "",
}: {
  htmlFor: string;
  children: React.ReactNode;
  className?: string;
}) => (
  <Label
    htmlFor={htmlFor}
    className={`ml-1 text-[color:var(--portal-text)] ${className}`}
  >
    {children}
  </Label>
);

/** Mensagem de erro de validação exibida logo abaixo do campo. */
const FieldError = ({ id, message }: { id: string; message: string | null }) =>
  message ? (
    <p id={id} role="alert" className="ml-1 text-xs font-medium leading-snug text-red-500">
      {message}
    </p>
  ) : null;

/** Cor do anel/borda que destaca um campo com erro em qualquer estilo visual. */
const PORTAL_ERROR_COLOR = "#f87171";

type LegalDocKey = "termos" | "politica" | "central";

const LEGAL_DOC_TITLES: Record<LegalDocKey, string> = {
  termos: "Termos de Uso",
  politica: "Política de Privacidade",
  central: "Central de Privacidade",
};

/**
 * Modal com o texto integral dos documentos jurídicos, aberto de dentro
 * do próprio portal: o visitante lê sem sair do fluxo de check-in. Nada
 * de target="_blank" — na janelinha do portal cativo (Android/iOS), abrir
 * outra aba ejetava a pessoa do cadastro. O painel usa o mesmo visual
 * escuro das páginas jurídicas públicas, de onde o texto é importado.
 */
function LegalDocModal({ doc, onClose }: { doc: LegalDocKey; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  const meta =
    doc === "termos"
      ? LEGAL_DOCUMENTS.termsOfUse
      : doc === "politica"
        ? LEGAL_DOCUMENTS.privacyPolicy
        : LEGAL_DOCUMENTS.dataSubjectRights;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label={LEGAL_DOC_TITLES[doc]}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92svh] w-full max-w-2xl flex-col overflow-hidden bg-slate-950 text-slate-100 shadow-2xl max-sm:h-[92svh] sm:rounded-3xl sm:border sm:border-white/10"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">
              {LEGAL_DOC_TITLES[doc]}
            </h2>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Versão {meta.version} · Atualizado em {meta.updatedAt}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="rounded-full border border-white/15 p-1.5 text-slate-300 transition hover:border-white/40 hover:text-white"
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="legal-content space-y-8 overflow-y-auto p-5 sm:p-7">
          {doc === "termos" ? (
            <TermsOfUseContent />
          ) : doc === "politica" ? (
            <PrivacyPolicyContent />
          ) : (
            <>
              <PrivacyCenterRequestsContent />
              <PrivacyCenterHowToContent />
              <PrivacyCenterContactContent />
              <PrivacyCenterMoreContent />
            </>
          )}
        </div>
        <div className="border-t border-white/10 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-full bg-cyan-400 py-2.5 text-sm font-semibold text-slate-950 transition hover:bg-cyan-300"
          >
            Voltar ao cadastro
          </button>
        </div>
      </div>
    </div>
  );
}

function PortalPage() {
  const initialPortal = Route.useLoaderData();
  const { slug } = Route.useParams();
  // Os dados vêm do loader (portal real, ao vivo) — sem refetch no
  // cliente (antes, cada volta de foco na aba chamava getPortal de novo).
  // A resposta do loader é cacheada 24h no navegador (vercel.json), por
  // isso a demonstração só consulta o banco 1x ao dia por visitante.
  const portal = initialPortal;
  const submit = useServerFn(submitPortalLead);
  const [done, setDone] = useState<{
    isReturning: boolean;
    connectionsCount: number;
    hotspotRedirectUrl?: string | null;
    hotspotAccess?: { loginUrl: string; username: string; password: string; destination: string | null } | null;
    checkinBlocked?: boolean;
    blockedUntil?: string | null;
  } | null>(null);
  const [clock, setClock] = useState(Date.now());
  useEffect(() => {
    if (!done?.checkinBlocked) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [done?.checkinBlocked]);
  const [countryKey, setCountryKey] = useState(`${defaultCountry.code}|${defaultCountry.name}`);
  const [form, setForm] = useState({
    fullName: "",
    phone: "",
    city: "",
    // Verificação de idade (ECA Digital): "" = ainda não respondeu.
    ageGroup: "" as "" | "adult" | "minor",
    guardianName: "",
    guardianConsent: false,
    consent: false,
    marketingConsent: false,
  });
  // Feedback de validação por campo: o erro aparece quando o campo foi
  // tocado (blur) ou quando houve uma tentativa de envio com o form inválido.
  const [touched, setTouched] = useState({
    fullName: false,
    phone: false,
    city: false,
    ageGroup: false,
    guardianName: false,
    guardianConsent: false,
    consent: false,
    marketingConsent: false,
  });
  const [submitAttempted, setSubmitAttempted] = useState(false);
  // Documento jurídico aberto no modal (Termos/Política/Central), sem
  // sair da página do portal.
  const [legalDoc, setLegalDoc] = useState<LegalDocKey | null>(null);
  const markTouched = (field: keyof typeof touched) =>
    setTouched((current) => (current[field] ? current : { ...current, [field]: true }));

  // Rolagem CONTIDA neste documento. NUNCA use element.scrollIntoView()
  // aqui: o portal vive embutido num iframe na landing e o scrollIntoView
  // propaga para a página-mãe (o iframe é same-origin), puxando a vista
  // do usuário para cima enquanto ele está lá embaixo no painel.
  // window.scrollTo rola SOMENTE o documento do iframe — a página-mãe
  // nunca se mexe. Em portal aberto sozinho o comportamento é idêntico.
  //
  // Rolagem MÍNIMA ("nearest"), nunca centralizada: centralizar o botão
  // Conectar — último elemento do formulário — rolava o documento até o
  // fim e o botão parava no meio da tela, com um vão preto embaixo (só o
  // rodapé pequeno existe abaixo dele). "Nearest" rola só o necessário e
  // o botão fica na posição padrão, embaixo na tela. Ver
  // src/lib/scroll-into-view.ts.
  // `reserveStickyButton`: no celular o botão Conectar é `max-sm:sticky
  // bottom-2` e ocupa a base da tela — um campo rolado para a base ficaria
  // escondido atrás dele. Com a reserva (72px = 56 do botão + 8 do bottom-2
  // + 8 de folga) o campo para acima do botão. NUNCA passar para o próprio
  // botão: ele É a barra fixa e tem que ficar embaixo. Só existe abaixo de
  // 640px (o breakpoint `sm` do Tailwind, igual ao `max-sm:sticky`).
  const scrollIntoViewLocal = (
    element: HTMLElement | null,
    options?: { reserveStickyButton?: boolean },
  ) => {
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const target = nearestScrollTarget({
      elementTop: rect.top,
      elementBottom: rect.bottom,
      scrollY: window.scrollY,
      viewportHeight: window.innerHeight,
      bottomReserve:
        options?.reserveStickyButton && window.innerWidth < 640 ? 72 : 0,
    });
    if (target === null) return;
    window.scrollTo({ top: target, behavior: "smooth" });
  };

  // Demonstração (autoplay=1): o portal vive num iframe na landing e a
  // barra de rolagem lateral do documento aparece dentro do celular — feio.
  // Esconde SÓ a barra (classe no <html> + regra no styles.css); a rolagem
  // programática da demonstração (window.scrollTo) continua funcionando.
  // No portal real (sem autoplay=1) nada muda.
  // useLayoutEffect (antes da pintura) e não useEffect: a classe tem que
  // estar presente antes do primeiro paint da hidratação. O script inline
  // do head cobre o parse inicial; este efeito é a garantia para navegações
  // no cliente e caso o script não rode.
  useLayoutEffect(() => {
    if (new URLSearchParams(window.location.search).get("autoplay") !== "1") return;
    document.documentElement.classList.add("demo-no-scrollbar");
    return () => {
      document.documentElement.classList.remove("demo-no-scrollbar");
    };
  }, []);

  useEffect(() => {
    if (slug !== "demo-efraim" && slug !== "demo-barao") return;
    if (new URLSearchParams(window.location.search).get("autoplay") !== "1") return;
    let cancelled = false;
    const demoFields = [
      ["fullName", "Cliente Demonstração"],
      ["phone", "(47) 99999-0000"],
      ["city", slug === "demo-efraim" ? "Joinville" : "Camboriú"],
    ] as const;
    const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
    // Rolagem ANCORADA no conteúdo: só avança quando o elemento fica
    // visível de verdade na tela (em vez de chutar um tempo fixo, que
    // quebra o ritmo toda vez que o formulário muda de tamanho).
    const scrollToVisible = (
      element: HTMLElement | null,
      options?: { reserveStickyButton?: boolean },
    ): Promise<void> =>
      new Promise((resolve) => {
        if (!element) {
          resolve();
          return;
        }
        const rect = element.getBoundingClientRect();
        // Com a reserva, "visível" termina acima do botão fixo — um campo
        // atrás do botão (base ≤ altura da tela, mas > 756px) NÃO está
        // visível e precisa rolar.
        const visibleBottom =
          options?.reserveStickyButton && window.innerWidth < 640
            ? window.innerHeight - 72
            : window.innerHeight;
        if (rect.top >= 0 && rect.bottom <= visibleBottom) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          resolve();
        };
        const observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((entry) => entry.isIntersecting)) finish();
          },
          { threshold: 0.5 },
        );
        observer.observe(element);
        scrollIntoViewLocal(element, options);
        // Rede de segurança: a demo nunca trava se o observer não disparar
        window.setTimeout(finish, 2500);
      });
    const run = async () => {
      await pause(1300);
      for (const [field, value] of demoFields) {
        if (cancelled) return;
        // Nome já está visível no topo: rolar ali esconderia o
        // vídeo e o banner antes de dar tempo de vê-los. A rolagem da
        // demonstração só começa no WhatsApp (e segue nos campos abaixo).
        if (field !== "fullName") {
          await scrollToVisible(document.getElementById(field), {
            reserveStickyButton: true,
          });
          if (cancelled) return;
          await pause(350);
        }
        for (let position = 1; position <= value.length; position += 1) {
          if (cancelled) return;
          setForm((current) => ({ ...current, [field]: value.slice(0, position) }));
          await pause(95);
        }
        await pause(500);
      }
      if (cancelled) return;
      // Verificação de idade: a demonstração responde "18 anos ou mais"
      // antes do consentimento, como um visitante adulto faria.
      const ageAdult = document.getElementById("ageGroup-adult") as HTMLInputElement | null;
      await scrollToVisible(ageAdult, { reserveStickyButton: true });
      if (cancelled) return;
      await pause(350);
      if (ageAdult && !ageAdult.checked) ageAdult.click();
      await pause(500);
      if (cancelled) return;
      const consent = document.getElementById("consent") as HTMLInputElement | null;
      await scrollToVisible(consent, { reserveStickyButton: true });
      if (cancelled) return;
      await pause(350);
      if (consent && !consent.checked) consent.click();
      await pause(800);
      if (cancelled) return;
      // Opcional: a demonstração também mostra o clique em "quero receber
      // ofertas" — o simulado autoriza o marketing antes de enviar.
      const marketingConsent = document.getElementById("marketingConsent") as HTMLInputElement | null;
      await scrollToVisible(marketingConsent, { reserveStickyButton: true });
      if (cancelled) return;
      await pause(350);
      if (marketingConsent && !marketingConsent.checked) marketingConsent.click();
      await pause(800);
      if (cancelled) return;
      const button = document.querySelector('button[type="submit"]') as HTMLButtonElement | null;
      await scrollToVisible(button);
      if (cancelled) return;
      await pause(400);
      if (cancelled || !button || button.disabled) return;
      button.animate(
        [{ filter: "brightness(1)" }, { filter: "brightness(1.5)", transform: "scale(1.025)" }, { filter: "brightness(1)" }],
        { duration: 650 },
      );
      await pause(680);
      if (!cancelled) button.click();
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [slug]);

  // Demonstração (autoplay=1): avisa a landing (iframe pai) quando o check-in
  // de demonstração chega na tela de sucesso, para o mockup reiniciar sozinho.
  // O loop é disparado pelo sucesso, não pelo relógio — não depende do tempo
  // de carregamento, então com carga lenta ou rápida o ciclo se repete para
  // sempre. Só age nas rotas demo com autoplay=1; no portal real nada muda.
  useEffect(() => {
    if (!done) return;
    if (slug !== "demo-efraim" && slug !== "demo-barao") return;
    if (new URLSearchParams(window.location.search).get("autoplay") !== "1") return;
    if (window.parent === window) return;
    try {
      window.parent.postMessage({ type: "manos-demo-success", slug }, window.location.origin);
    } catch {
      // Sem acesso ao pai (origem diferente): nada a avisar.
    }
  }, [done, slug]);

  const selectedCountry = useMemo(
    () => countries.find((c) => `${c.code}|${c.name}` === countryKey) ?? defaultCountry,
    [countryKey],
  );

  const isBrazil = selectedCountry.code === "+55";

  // Parte 3 (Zeigarnik): lembrar quem já fez check-in NESTE aparelho.
  // Os dados do formulário ficam no localStorage (por slug) e voltam
  // pré-preenchidos na próxima visita. Os consentimentos NUNCA voltam
  // marcados: o aceite é sempre uma ação nova do visitante.
  const [prefilled, setPrefilled] = useState(false);
  const prefillKey = `manos:portal:lead:${slug}`;
  const saveLeadLocal = () => {
    try {
      window.localStorage.setItem(
        prefillKey,
        JSON.stringify({
          fullName: form.fullName,
          phone: form.phone,
          city: form.city,
          countryCode: selectedCountry.code,
          // O pré-preenchimento expira em 90 dias: dado pessoal guardado
          // só no aparelho do visitante, sem prazo, vira passivo.
          savedAt: Date.now(),
        }),
      );
    } catch {
      // Armazenamento indisponível (modo privado/CNA): segue sem lembrar.
    }
  };
  const clearPrefill = () => {
    try {
      window.localStorage.removeItem(prefillKey);
    } catch {
      // Sem armazenamento: só limpa o formulário.
    }
    setForm({ fullName: "", phone: "", city: "", ageGroup: "", guardianName: "", guardianConsent: false, consent: false, marketingConsent: false });
    setPrefilled(false);
  };

  useEffect(() => {
    // Pré-preenche uma única vez, na abertura, e só se o formulário ainda
    // estiver virgem (não atropela o autoplay da demonstração).
    if (new URLSearchParams(window.location.search).get("autoplay") === "1") return;
    try {
      const raw = window.localStorage.getItem(prefillKey);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        fullName?: string;
        phone?: string;
        city?: string;
        countryCode?: string;
        savedAt?: number;
      };
      // Pré-preenchimento com mais de 90 dias é descartado (LGPD: retenção
      // definida na Política de Privacidade, seção 7). Registros antigos,
      // sem savedAt, continuam valendo e ganham o prazo no próximo check-in.
      if (typeof saved.savedAt === "number" && Date.now() - saved.savedAt > 90 * 24 * 60 * 60 * 1000) {
        try {
          window.localStorage.removeItem(prefillKey);
        } catch {
          // Sem acesso ao armazenamento: segue com o formulário vazio.
        }
        return;
      }
      if (!saved.fullName && !saved.phone) return;
      setForm((current) =>
        current.fullName || current.phone
          ? current
          : {
              fullName: saved.fullName ?? "",
              phone: saved.phone ?? "",
              city: saved.city ?? "",
              ageGroup: "",
              guardianName: "",
              guardianConsent: false,
              consent: false,
              marketingConsent: false,
            },
      );
      if (saved.countryCode) {
        const country = countries.find((c) => c.code === saved.countryCode);
        if (country) setCountryKey(`${country.code}|${country.name}`);
      }
      setPrefilled(true);
    } catch {
      // Sem armazenamento ou JSON inválido: fluxo normal, form vazio.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  const mutation = useMutation({
    mutationFn: async () => {
      // Capture parameters from URL
      const searchParams = new URLSearchParams(window.location.search);
      const validUrlOrUndefined = (value: string | null) => {
        if (!value) return undefined;
        try {
          new URL(value);
          return value;
        } catch {
          return undefined;
        }
      };
      const mac = searchParams.get("mac") || searchParams.get("client_mac");
      const ip = searchParams.get("ip") || searchParams.get("client_ip");
      const apMac = searchParams.get("ap_mac") || searchParams.get("called_station_id");
      const hotspotLogin = validUrlOrUndefined(searchParams.get("link-login"));
      const hotspotLoginOnly = validUrlOrUndefined(searchParams.get("link-login-only"));
      const hotspotOrig = validUrlOrUndefined(searchParams.get("link-orig"));
      // RouterOS can send link-orig-esc as an escaped fragment rather than a URL.
      // It is only a post-login destination, so omit it when it is not valid.
      const hotspotLinkOrig = validUrlOrUndefined(searchParams.get("link-orig-esc"));
      const hotspotHandoff = searchParams.get("handoff") || document.cookie
        .split(";")
        .map((item) => item.trim())
        .find((item) => item.startsWith("manos_hotspot_handoff="))
        ?.slice("manos_hotspot_handoff=".length);

      // Re-validate inside to be safe
      const digits = form.phone.replace(/\D/g, "");
      const ddiDigits = selectedCountry.code.replace(/\D/g, "");
      const cleanPhoneDigits = digits.startsWith(ddiDigits)
        ? digits.slice(ddiDigits.length)
        : digits;

      const isNameValid = form.fullName.trim().length >= 3;
      const isCityValid = form.city.trim().length >= 2;
      const isPhoneValid =
        cleanPhoneDigits.length >= 8 &&
        cleanPhoneDigits.length <= 15 &&
        !/^0+$/.test(cleanPhoneDigits);
      const isMinor = form.ageGroup === "minor";
      const isAgeValid =
        (form.ageGroup === "adult" || form.ageGroup === "minor") &&
        (!isMinor || form.guardianName.trim().length >= 3) &&
        (!isMinor || form.guardianConsent);
      if (!isNameValid || !isCityValid || !isPhoneValid || !isAgeValid || !form.consent) {
        throw new Error("Por favor, preencha todos os campos corretamente");
      }

      return submit({
        data: {
          slug,
          fullName: form.fullName.trim(),
          phone: cleanPhoneDigits,
          city: form.city.trim(),
          countryCode: selectedCountry.code,
          ageGroup: form.ageGroup as "adult" | "minor",
          guardianName: isMinor ? form.guardianName.trim() : undefined,
          guardianConsent: isMinor ? form.guardianConsent : undefined,
          consent: true,
          marketingConsent: form.marketingConsent,
          deviceType: detectDevice(navigator.userAgent),
          userAgent: navigator.userAgent.slice(0, 400),
          mac: mac || undefined,
          ip: ip || undefined,
          apMac: apMac || undefined,
          hotspotLogin,
          hotspotLoginOnly,
          hotspotOrig,
          hotspotLinkOrig,
          hotspotHandoff,
        },
      });
    },
    onSuccess: (result) => {
      // Check-in aceito: lembra os dados neste aparelho (Parte 3).
      if (!result.checkinBlocked) saveLeadLocal();
      if (result.checkinBlocked) {
        setDone({ isReturning: false, connectionsCount: 0, checkinBlocked: true, blockedUntil: result.blockedUntil });
        return;
      }
      // HotSpot authentication must be submitted directly to RouterOS. This
      // is the stable captive-portal flow: RouterOS performs the RADIUS
      // exchange and then follows the configured destination (Instagram).
      if (result.hotspotAccess) {
        setDone({ isReturning: false, connectionsCount: 0, hotspotRedirectUrl: result.hotspotAccess.destination, hotspotAccess: result.hotspotAccess });
        return;
      }
      setDone({
        isReturning: result.isReturning,
        connectionsCount: result.connectionsCount,
        hotspotRedirectUrl: result.hotspotReturnUrl,
        hotspotAccess: result.hotspotAccess,
      });
    },
    onError: (error: Error) => {
      const msg = error.message || "";
      if (msg.includes("violates") || msg.includes("foreign key") || msg.includes("duplicate")) {
        toast.error("Não foi possível processar seu cadastro. Verifique os dados.");
      } else {
        toast.error(msg);
      }
    },
  });

  const fieldValidity = useMemo(() => {
    const isNameValid = form.fullName.trim().length >= 3;
    const isCityValid = form.city.trim().length >= 2;

    const digits = form.phone.replace(/\D/g, "");
    const ddiDigits = selectedCountry.code.replace(/\D/g, "");
    const cleanPhoneDigits = digits.startsWith(ddiDigits) ? digits.slice(ddiDigits.length) : digits;
    const isPhoneValid =
      cleanPhoneDigits.length >= 8 &&
      cleanPhoneDigits.length <= 15 &&
      !/^0+$/.test(cleanPhoneDigits);
    const isMinor = form.ageGroup === "minor";

    return {
      fullName: isNameValid,
      phone: isPhoneValid,
      city: isCityValid,
      ageGroup: form.ageGroup === "adult" || form.ageGroup === "minor",
      guardianName: !isMinor || form.guardianName.trim().length >= 3,
      guardianConsent: !isMinor || form.guardianConsent,
      consent: form.consent,
      // Consentimento de marketing é opcional: nunca bloqueia o envio nem
      // gera erro — o mecanismo de erro cobre os dois consentimentos, mas só
      // o obrigatório pode ficar inválido.
      marketingConsent: true,
    };
  }, [form, selectedCountry]);

  const isFormValid =
    fieldValidity.fullName &&
    fieldValidity.phone &&
    fieldValidity.city &&
    fieldValidity.ageGroup &&
    fieldValidity.guardianName &&
    fieldValidity.guardianConsent &&
    fieldValidity.consent &&
    !mutation.isPending;

  // Erro visível por campo: só aparece depois do toque (blur) ou de uma
  // tentativa de envio, para não assustar quem ainda está preenchendo.
  const fieldErrors: Record<keyof typeof touched, string | null> = {
    fullName:
      !fieldValidity.fullName && (touched.fullName || submitAttempted)
        ? form.fullName.trim()
          ? "Nome muito curto — digite seu nome completo"
          : "Digite seu nome completo"
        : null,

    phone:
      !fieldValidity.phone && (touched.phone || submitAttempted)
        ? form.phone.replace(/\D/g, "")
          ? "WhatsApp incompleto — confira o número"
          : "Digite seu WhatsApp"
        : null,
    city:
      !fieldValidity.city && (touched.city || submitAttempted)
        ? "Digite sua cidade"
        : null,
    ageGroup:
      !fieldValidity.ageGroup && (touched.ageGroup || submitAttempted)
        ? "Informe se você tem 18 anos ou mais"
        : null,
    guardianName:
      !fieldValidity.guardianName && (touched.guardianName || submitAttempted)
        ? "Informe o nome do responsável"
        : null,
    guardianConsent:
      !fieldValidity.guardianConsent && (touched.guardianConsent || submitAttempted)
        ? "O responsável precisa autorizar"
        : null,
    consent:
      !fieldValidity.consent && (touched.consent || submitAttempted)
        ? "Marque para continuar"
        : null,
    marketingConsent: null,
  };

  if (!portal) return <PortalUnavailable />;

  // Ciclo suspenso (Bloco 2): tela clara, sem formulário de check-in.
  if ("suspended" in portal && portal.suspended) {
    return <PortalSuspended companyName={portal.companyName} />;
  }

  // Caixa Extra v1 (PR 3): modo pago → portal pago (planos, QR, resgate).
  // A demonstração da landing nunca vira paga. O portal gratuito não muda.
  const isDemo = slug === "demo-efraim" || slug === "demo-barao";
  if (!isDemo && "paid" in portal && portal.paid?.mode === "pago") {
    return <PaidPortalPage portal={portal} slug={slug} />;
  }

  if (done) {

  const remainingSeconds = done.checkinBlocked && done.blockedUntil
    ? Math.max(0, Math.ceil((new Date(done.blockedUntil).getTime() - clock) / 1000))
    : 0;
  const remainingLabel = `${Math.floor(remainingSeconds / 60)}:${String(remainingSeconds % 60).padStart(2, "0")}`;
    return (
      <PortalSuccess
        portal={portal}
        done={done}
        remainingSeconds={remainingSeconds}
        isDemo={slug === "demo-efraim" || slug === "demo-barao"}
      />
    );
  }

  const theme = portalTheme(portal.appearance);
  const style = portal.appearance.visualStyle as PortalVisualStyle;
  const Layout = portalLayoutFor(style);

  // O estilo inline do tema define a cor da borda; para destacar o erro,
  // sobrescrevemos borda + anel mantendo o restante do estilo do campo.
  const inputStyleWithError = (hasError: boolean): React.CSSProperties =>
    hasError
      ? {
          ...theme.inputStyle,
          borderColor: PORTAL_ERROR_COLOR,
          boxShadow: `0 0 0 1px ${PORTAL_ERROR_COLOR}`,
        }
      : theme.inputStyle;

  const logoMaxClass =
    style === "vibrante"
      ? "max-h-[140px] max-w-[340px] lg:max-h-[170px] lg:max-w-[400px] max-sm:max-h-[110px]"
      : style === "elegante"
        ? "max-h-[110px] max-w-[300px] lg:max-h-[130px] max-sm:max-h-[88px]"
        : style === "minimalista"
          ? "max-h-[100px] max-w-[280px] lg:max-h-[120px] max-sm:max-h-[80px]"
          : "max-h-[120px] max-w-[320px] lg:max-h-[150px] max-sm:max-h-[96px]";

  const fieldSizeClass = theme.fieldClass;

  /* Posicionamento da logo/identidade — vale para todos os estilos, desktop e mobile. */
  const pos = portal.appearance.logoPosition;
  const identityAlignClass =
    pos === "right" ? "items-end text-right" : pos === "left" ? "items-start text-left" : "items-center text-center";
  const inlineAlignClass = pos === "right" ? "justify-end" : pos === "left" ? "justify-start" : "justify-center";

  const identity = (
    <div
      className={`flex flex-col ${
        style === "elegante" ? "gap-5 max-sm:gap-3" : style === "minimalista" ? "gap-4 max-sm:gap-3" : "gap-3 max-sm:gap-2"
      } ${identityAlignClass}`}
    >

      {portal.logoUrl ? (
        <img
          src={portal.logoUrl}
          alt={`Logo ${portal.companyName}`}
          className={`h-auto w-auto bg-transparent object-contain ${logoMaxClass}`}
        />
      ) : (
        <span
          className="font-display text-3xl font-black tracking-tight max-sm:text-2xl"
          style={{ color: "var(--portal-accent-on)" }}
        >
          {(portal.companyName || portal.name).charAt(0)}
        </span>
      )}

      <div className="space-y-2 max-sm:space-y-1.5">
        <h1 className={`text-[color:var(--portal-text)] ${theme.typography.titleClass}`}>
          {portal.companyName || portal.name}
        </h1>
        <p
          className={`flex items-center gap-1.5 text-[color:var(--portal-muted)] ${theme.typography.subtitleClass} ${inlineAlignClass}`}
        >
          <Radar className="size-3.5" style={{ color: "var(--portal-accent-on)" }} />
          {portal.location || "Unidade Manos Tech"}
        </p>
        {portal.campaignDescription && (
          <p className={`text-[color:var(--portal-text)] ${theme.typography.bodyClass}`}>
            {style === "elegante" ? `"${portal.campaignDescription}"` : portal.campaignDescription}
          </p>
        )}
      </div>
    </div>
  );



  const banner =
    portal.bannerUrls.length > 0 ? (
      <BannerCarousel
        urls={portal.bannerUrls}
        alt={`Banner de ${portal.companyName}`}
        appearance={portal.appearance}
        // Demonstração (slugs demo da landing, autoplay=1): o slide de vídeo
        // mostra só a foto de capa — o .mp4 (4MB no Boteco) não é baixado.
        // No portal real o vídeo toca normalmente, com a foto de capa por
        // baixo até o primeiro quadro chegar.
        demoMode={slug === "demo-efraim" || slug === "demo-barao"}
      />
    ) : null;

  const quickInfoItems = (portal.appearance.quickInfo as unknown[]).filter(
    (info: unknown): info is string => typeof info === "string" && Boolean(info),
  );
  const quickInfo =
    quickInfoItems.length > 0 ? (
      <div
        className={
          style === "minimalista"
            ? `flex flex-wrap items-center gap-x-5 gap-y-2 ${inlineAlignClass}`
            : `flex flex-wrap gap-2 ${style === "elegante" ? "justify-center" : inlineAlignClass}`
        }
      >
        {quickInfoItems.map((info) =>
          style === "minimalista" ? (
            <span key={info} className="text-xs text-[color:var(--portal-muted)]">
              {info}
            </span>
          ) : (
            <div
              key={info}
              className={`${theme.chipClass} px-3.5 py-1.5 text-center text-xs text-[color:var(--portal-text)] ${
                style === "vibrante" ? "font-bold uppercase tracking-wide" : ""
              }`}
              style={theme.chipStyle}
            >
              {info}
            </div>
          ),
        )}
      </div>
    ) : null;

  const sponsors =
    portal.kind === "event" && portal.sponsors.length > 0 ? (
      <SponsorsCarousel sponsors={portal.sponsors} appearance={portal.appearance} />
    ) : null;

  const footer = (
    <div className="flex flex-col items-center space-y-1 pb-8 text-center opacity-60">
      <p className="flex items-center gap-1.5 text-[9px] font-medium uppercase tracking-widest text-[color:var(--portal-faint)]">
        <ShieldCheck className="size-3" style={{ color: "var(--portal-accent-on)" }} />
        Navegação segura e criptografada
      </p>
      <p className="text-[10px] text-[color:var(--portal-faint)]">
        Tecnologia <span className="font-semibold">Manos Tech</span>
      </p>
      {portal.resellerBrandName ? (
        <p className="text-[10px] text-[color:var(--portal-faint)]">
          Fornecido por <span className="font-semibold">{portal.resellerBrandName}</span>
        </p>
      ) : null}
    </div>
  );

  const formNode = (
    <form
      // noValidate: a validação é nossa (erros por campo em pt-BR). Sem isso,
      // o navegador bloquearia o submit com seus balões nativos em inglês e o
      // feedback por campo nunca apareceria.
      noValidate
      className={style === "minimalista" ? "space-y-6 max-sm:space-y-5" : "space-y-5 max-sm:space-y-3"}
      onSubmit={(event) => {
        event.preventDefault();
        if (mutation.isPending) return;
        if (!isFormValid) {
          // O botão responde ao toque mesmo inválido: revela todos os erros
          // e leva o visitante até o primeiro campo que precisa de atenção.
          setSubmitAttempted(true);
          const firstInvalid = (
            [
              ["fullName", fieldValidity.fullName],
              ["phone", fieldValidity.phone],
              ["city", fieldValidity.city],
              ["ageGroup", fieldValidity.ageGroup],
              ["guardianName", fieldValidity.guardianName],
              ["guardianConsent", fieldValidity.guardianConsent],
              ["consent", fieldValidity.consent],
            ] as const
          ).find(([, valid]) => !valid)?.[0];
          if (firstInvalid) {
            window.requestAnimationFrame(() => {
              const element = document.getElementById(firstInvalid);
              if (!element) return;
              scrollIntoViewLocal(element, { reserveStickyButton: true });
              if (element instanceof HTMLInputElement && element.type !== "checkbox") {
                element.focus({ preventScroll: true });
              }
            });
          }
          return;
        }
        // Formulário válido: comportamento idêntico ao anterior — demo
        // conclui localmente; portal real envia o cadastro.
        if (slug === "demo-efraim" || slug === "demo-barao") {
          saveLeadLocal();
          setDone({ isReturning: false, connectionsCount: 1 });
          return;
        }
        mutation.mutate();
      }}
    >
      {prefilled && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] px-3.5 py-2.5 text-sm text-[color:var(--portal-text)]">
          <span>👋 Que bom te ver de novo! Seus dados já estão preenchidos — confira e toque em Conectar.</span>
          <button type="button" onClick={clearPrefill} className="shrink-0 font-medium underline underline-offset-2">
            Não sou eu
          </button>
        </div>
      )}
      <div className={style === "minimalista" ? "grid gap-5 sm:grid-cols-2" : "grid gap-4 sm:grid-cols-2"}>

                  <div className="space-y-1.5 sm:col-span-2">
                    <FieldLabel htmlFor="fullName" className={theme.labelClass}>Nome completo *</FieldLabel>
                    <Input
                      id="fullName"
                      required
                      autoComplete="name"
                      value={form.fullName}
                      onChange={(e) => setForm((f) => ({ ...f, fullName: e.target.value }))}
                      onBlur={() => markTouched("fullName")}
                      aria-invalid={fieldErrors.fullName ? true : undefined}
                      aria-describedby={fieldErrors.fullName ? "fullName-error" : undefined}
                      placeholder="Ex: João Silva"
                      className={`${fieldSizeClass} transition-all placeholder:text-[color:var(--portal-faint)] ${theme.inputClass}`}
                      style={inputStyleWithError(Boolean(fieldErrors.fullName))}
                    />
                    <FieldError id="fullName-error" message={fieldErrors.fullName} />
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <FieldLabel htmlFor="phone" className={theme.labelClass}>WhatsApp *</FieldLabel>
                    <div className="flex items-stretch gap-2">
                      <Select value={countryKey} onValueChange={setCountryKey}>
                        <SelectTrigger
                          className={`portal-country-trigger ${fieldSizeClass} w-[116px] shrink-0 justify-between gap-1 sm:w-[128px] ${theme.inputClass}`}
                          style={theme.inputStyle}
                          aria-label="País"
                        >
                          <span className="flex items-center gap-1.5 whitespace-nowrap">
                            <span className="text-base leading-none">{selectedCountry.flag}</span>
                            <span className="text-xs font-medium">{selectedCountry.code}</span>
                          </span>
                        </SelectTrigger>
                        <SelectContent
                          position="popper"
                          sideOffset={6}
                          className={`portal-select-content ${theme.rootClass} ${theme.typography.fontClass}`}
                          style={{
                            ...theme.rootStyle,
                            background: theme.palette.surface,
                            borderColor: theme.palette.border,
                            color: theme.palette.text,
                          }}
                        >
                          {countries.map((country) => (
                            <SelectItem
                              key={`${country.code}|${country.name}`}
                              value={`${country.code}|${country.name}`}
                              className="text-[color:var(--portal-text)]"
                            >
                              <span className="flex items-center gap-2 whitespace-nowrap">
                                <span className="text-base leading-none">{country.flag}</span>
                                <span className="text-xs font-medium">{country.code}</span>
                                <span className="hidden text-[11px] text-[color:var(--portal-muted)] sm:inline">
                                  {country.name}
                                </span>
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Input
                        id="phone"
                        required
                        inputMode="tel"
                        autoComplete="tel"
                        value={form.phone}
                        maxLength={isBrazil ? 15 : 24}
                        onChange={(e) =>
                          setForm((f) => ({
                            ...f,
                            phone: isBrazil ? formatBrazilPhone(e.target.value) : e.target.value.replace(/[^\d\s()+.-]/g, ""),
                          }))
                        }
                        onBlur={() => markTouched("phone")}
                        aria-invalid={fieldErrors.phone ? true : undefined}
                        aria-describedby={fieldErrors.phone ? "phone-error" : undefined}
                        placeholder={isBrazil ? "(00) 00000-0000" : "Número"}
                        className={`${fieldSizeClass} flex-1 transition-all placeholder:text-[color:var(--portal-faint)] ${theme.inputClass}`}
                        style={inputStyleWithError(Boolean(fieldErrors.phone))}
                      />
                    </div>
                    <FieldError id="phone-error" message={fieldErrors.phone} />
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <FieldLabel htmlFor="city" className={theme.labelClass}>Cidade *</FieldLabel>
                    <Input
                      id="city"
                      required
                      value={form.city}
                      onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
                      onBlur={() => markTouched("city")}
                      aria-invalid={fieldErrors.city ? true : undefined}
                      aria-describedby={fieldErrors.city ? "city-error" : undefined}
                      placeholder="Sua cidade atual"
                      className={`${fieldSizeClass} transition-all placeholder:text-[color:var(--portal-faint)] ${theme.inputClass}`}
                      style={inputStyleWithError(Boolean(fieldErrors.city))}
                    />
                    <FieldError id="city-error" message={fieldErrors.city} />
                  </div>
                </div>

                {/* Verificação de idade (ECA Digital, Lei 15.211/2025): pergunta
                    obrigatória antes do consentimento. Menor de 18 anos só
                    conecta com o nome do responsável e o aceite dele. */}
                <fieldset
                  id="ageGroup"
                  className="space-y-2"
                  aria-describedby={fieldErrors.ageGroup ? "ageGroup-error" : undefined}
                >
                  <legend className={theme.labelClass}>Você tem 18 anos ou mais? *</legend>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] px-3.5 py-2.5 text-sm text-[color:var(--portal-text)]">
                      <input
                        id="ageGroup-adult"
                        type="radio"
                        name="ageGroup"
                        value="adult"
                        checked={form.ageGroup === "adult"}
                        onChange={() => {
                          setForm((f) => ({ ...f, ageGroup: "adult", guardianName: "", guardianConsent: false }));
                          markTouched("ageGroup");
                        }}
                        className="size-4 shrink-0"
                        style={{ accentColor: "var(--portal-accent-on)" }}
                      />
                      Sim, tenho 18 anos ou mais
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] px-3.5 py-2.5 text-sm text-[color:var(--portal-text)]">
                      <input
                        id="ageGroup-minor"
                        type="radio"
                        name="ageGroup"
                        value="minor"
                        checked={form.ageGroup === "minor"}
                        onChange={() => {
                          setForm((f) => ({ ...f, ageGroup: "minor" }));
                          markTouched("ageGroup");
                        }}
                        className="size-4 shrink-0"
                        style={{ accentColor: "var(--portal-accent-on)" }}
                      />
                      Não, tenho menos de 18 anos
                    </label>
                  </div>
                  <FieldError id="ageGroup-error" message={fieldErrors.ageGroup} />
                  {form.ageGroup === "minor" && (
                    <div className="space-y-1.5 pt-1">
                      <FieldLabel htmlFor="guardianName" className={theme.labelClass}>Nome do responsável *</FieldLabel>
                      <Input
                        id="guardianName"
                        required
                        value={form.guardianName}
                        onChange={(e) => setForm((f) => ({ ...f, guardianName: e.target.value }))}
                        onBlur={() => markTouched("guardianName")}
                        aria-invalid={fieldErrors.guardianName ? true : undefined}
                        aria-describedby={fieldErrors.guardianName ? "guardianName-error" : undefined}
                        placeholder="Nome completo do responsável"
                        className={`${fieldSizeClass} transition-all placeholder:text-[color:var(--portal-faint)] ${theme.inputClass}`}
                        style={inputStyleWithError(Boolean(fieldErrors.guardianName))}
                      />
                      <FieldError id="guardianName-error" message={fieldErrors.guardianName} />
                      <label htmlFor="guardianConsent" className="flex cursor-pointer items-start gap-2.5 pt-1">
                        <input
                          id="guardianConsent"
                          type="checkbox"
                          checked={form.guardianConsent}
                          onChange={(e) => {
                            setForm((f) => ({ ...f, guardianConsent: e.target.checked }));
                            markTouched("guardianConsent");
                          }}
                          aria-invalid={fieldErrors.guardianConsent ? true : undefined}
                          aria-describedby={fieldErrors.guardianConsent ? "guardianConsent-error" : undefined}
                          className="mt-1 size-4 shrink-0 rounded border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] transition-all focus:ring-offset-transparent"
                          style={{ accentColor: "var(--portal-accent-on)" }}
                        />
                        <span className={`text-[color:var(--portal-muted)] ${theme.typography.lgpdClass}`}>
                          <strong className="text-[color:var(--portal-text)]">Sou o responsável</strong> e
                          autorizo o uso dos dados deste menor para liberar o Wi-Fi, conforme a
                          Política de Privacidade.
                        </span>
                      </label>
                      <FieldError id="guardianConsent-error" message={fieldErrors.guardianConsent} />
                    </div>
                  )}
                </fieldset>

                {/* LGPD: cada linguagem visual apresenta o consentimento de forma própria. */}
                <div
                  className={
                    style === "minimalista"
                      ? "space-y-3 border-t border-[color:var(--portal-border)] pt-4"
                      : style === "elegante"
                        ? "space-y-3 px-1 py-2 text-center"
                        : `space-y-2 p-3 ${theme.panelClass}`
                  }
                  style={style === "minimalista" || style === "elegante" ? undefined : theme.panelStyle}
                >
                  <div className="space-y-1">
                    {style === "minimalista" ? (
                      <p className={`text-[color:var(--portal-muted)] ${theme.labelClass}`}>
                        Privacidade
                      </p>
                    ) : style === "elegante" ? (
                      <p
                        className="text-[10px] font-medium uppercase tracking-[0.32em]"
                        style={{ color: "var(--portal-accent-on)" }}
                      >
                        Privacidade e consentimento
                      </p>
                    ) : (
                      <p className="text-xs font-semibold leading-snug text-[color:var(--portal-text)] sm:text-sm">
                        <span
                          className="font-bold uppercase tracking-wider"
                          style={{ color: "var(--portal-accent-on)" }}
                        >
                          LGPD
                        </span>
                        <span className="text-[color:var(--portal-text)]"> — Lei Geral de Proteção de Dados</span>
                      </p>
                    )}
                    <p className={`text-[color:var(--portal-muted)] ${theme.typography.lgpdClass}`}>
                      Seus dados são usados só para liberar e proteger este Wi-Fi. Ofertas são
                      opcionais — e você pode parar quando quiser.
                    </p>
                    {/* Texto completo do consentimento, expansível na própria
                        página: nada de parágrafo jurídico gigante no formulário
                        nem de link que tira o visitante do fluxo. */}
                    <details className="pt-0.5">
                      <summary
                        className={`cursor-pointer list-none text-[color:var(--portal-muted)] underline decoration-dotted underline-offset-2 ${theme.typography.lgpdClass}`}
                      >
                        Ver detalhes da privacidade
                      </summary>
                      <div
                        className={`space-y-2 pt-2 text-left text-[color:var(--portal-muted)] ${theme.typography.lgpdClass}`}
                      >
                        <p>
                          Coletamos nome, e-mail e WhatsApp — e a cidade, se você informar — para
                          identificar o seu cadastro, liberar a conexão com segurança e registrar o
                          seu consentimento. Sem esses dados, não conseguimos liberar o Wi-Fi.
                        </p>
                        <p>
                          Seus dados não são vendidos. Eles ficam guardados pelo período necessário
                          ao serviço e às obrigações legais, com acesso restrito e registro do
                          consentimento. A opção de ofertas é separada: vale só para o WhatsApp
                          informado neste cadastro e pode ser revogada a qualquer momento na
                          Central de Privacidade, aqui neste bloco.
                        </p>
                      </div>
                    </details>
                  </div>
                  <label
                    htmlFor="consent"
                    className={`flex cursor-pointer items-start gap-2.5 ${
                      style === "elegante"
                        ? "justify-center pt-1 text-left"
                        : style === "minimalista"
                          ? "pt-1"
                          : "border-t border-[color:var(--portal-border)] pt-2"
                    }`}
                  >
                    <input
                      id="consent"
                      type="checkbox"
                      checked={form.consent}
                      onChange={(e) => {
                        setForm((f) => ({ ...f, consent: e.target.checked }));
                        markTouched("consent");
                      }}
                      aria-invalid={fieldErrors.consent ? true : undefined}
                      aria-describedby={fieldErrors.consent ? "consent-error" : undefined}
                      className="mt-1 size-4 shrink-0 rounded border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] transition-all focus:ring-offset-transparent"
                      style={{
                        accentColor: "var(--portal-accent-on)",
                        ...(fieldErrors.consent
                          ? { outline: `2px solid ${PORTAL_ERROR_COLOR}`, outlineOffset: "2px" }
                          : {}),
                      }}
                    />
                    <span className={`text-[color:var(--portal-muted)] ${theme.typography.lgpdClass}`}>
                      <strong className="text-[color:var(--portal-text)]">Obrigatório:</strong> aceito os{" "}
                      <button type="button" onClick={() => setLegalDoc("termos")} className="underline">Termos de Uso</button> e a{" "}
                      <button type="button" onClick={() => setLegalDoc("politica")} className="underline">Política de Privacidade</button>{" "}
                      para o tratamento necessário à liberação e à segurança do Wi-Fi.
                    </span>
                  </label>
                  <FieldError id="consent-error" message={fieldErrors.consent} />
                  <label
                    htmlFor="marketingConsent"
                    className="flex cursor-pointer items-start gap-2.5 pt-1"
                  >
                    <input
                      id="marketingConsent"
                      type="checkbox"
                      checked={form.marketingConsent}
                      onChange={(e) => {
                        setForm((f) => ({ ...f, marketingConsent: e.target.checked }));
                        markTouched("marketingConsent");
                      }}
                      aria-invalid={fieldErrors.marketingConsent ? true : undefined}
                      aria-describedby={
                        fieldErrors.marketingConsent ? "marketingConsent-error" : undefined
                      }
                      className="mt-1 size-4 shrink-0 rounded border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] transition-all focus:ring-offset-transparent"
                      style={{ accentColor: "var(--portal-accent-on)" }}
                    />
                    <span className={`text-[color:var(--portal-muted)] ${theme.typography.lgpdClass}`}>
                      <strong className="text-[color:var(--portal-text)]">Opcional:</strong> quero receber
                      ofertas comerciais desta empresa pelo WhatsApp informado neste cadastro.
                    </span>
                  </label>
                  <FieldError id="marketingConsent-error" message={fieldErrors.marketingConsent} />
                  <p className={`text-[color:var(--portal-faint)] ${theme.typography.lgpdClass}`}>
                    Você pode revogar essa autorização ou exercer seus direitos na{" "}
                    <button type="button" onClick={() => setLegalDoc("central")} className="underline">
                      Central de Privacidade
                    </button>.
                  </p>
                </div>


      <Button
        type="submit"
        size="default"
        className={`z-10 w-full disabled:cursor-not-allowed disabled:opacity-100 max-sm:sticky max-sm:bottom-2 ${theme.buttonSizeClass} ${theme.buttonClass}`}
        style={!isFormValid || mutation.isPending ? theme.buttonDisabledStyle : theme.buttonStyle}
        // Não usamos `disabled` quando o formulário está inválido: o botão
        // precisa responder ao toque para revelar os erros e rolar até o
        // primeiro campo inválido (ver onSubmit). Ele só desabilita de fato
        // durante o envio. A aparência atenuada vem de buttonDisabledStyle.
        disabled={mutation.isPending}
        aria-disabled={!isFormValid && !mutation.isPending}
      >
        {mutation.isPending ? (
          <div className="flex items-center gap-2">
            <Loader2 className="size-5 animate-spin" />
            <span>Conectando...</span>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Wifi className="size-5" />
            <span>{portal.appearance.buttonText}</span>
          </div>
        )}
      </Button>
    </form>
  );

  return (
    <PortalShell maxWidth={portalLayoutMaxWidth[style]} appearance={portal.appearance}>
      <Layout
        theme={theme}
        identity={identity}
        banner={banner}
        quickInfo={quickInfo}
        form={formNode}
        sponsors={sponsors}
        footer={footer}
      />
      {legalDoc ? <LegalDocModal doc={legalDoc} onClose={() => setLegalDoc(null)} /> : null}
    </PortalShell>
  );
}



function PortalSuccess({
  portal,
  done,
  remainingSeconds,
  isDemo = false,
}: {
  // A tela de sucesso só existe após um check-in — e check-in não acontece
  // com o ciclo suspenso (a página devolve PortalSuspended antes do form).
  portal: Exclude<NonNullable<ReturnType<typeof Route.useLoaderData>>, { suspended: boolean }>;
  done: {
    connectionsCount: number;
    hotspotRedirectUrl?: string | null;
    hotspotAccess?: { loginUrl: string; username: string; password: string; destination: string | null } | null;
    checkinBlocked?: boolean;
    blockedUntil?: string | null;
  };
  remainingSeconds: number;
  isDemo?: boolean;
}) {
  const remainingLabel = `${Math.floor(remainingSeconds / 60)}:${String(remainingSeconds % 60).padStart(2, "0")}`;
  const sameName = portal.name.toLowerCase() === portal.companyName.toLowerCase();
  const finalRedirectUrl = useMemo(() => normalizeUrl(portal.redirectUrl), [portal.redirectUrl]);
  const isSocial = useMemo(() => isSocialUrl(finalRedirectUrl), [finalRedirectUrl]);
  const routerLoginUrl = useMemo(() => {
    if (!done.hotspotAccess) return null;
    const url = new URL(done.hotspotAccess.loginUrl);
    const handoff = new URLSearchParams({
      u: done.hotspotAccess.username,
      p: done.hotspotAccess.password,
      ...(done.hotspotAccess.destination ? { dst: done.hotspotAccess.destination } : {}),
    });
    url.hash = handoff.toString();
    return url.toString();
  }, [done.hotspotAccess]);
  const [isInIframe, setIsInIframe] = useState(false);
  // A HotSpot login points at the router's private HTTP address.  Do not send
  // it through an iframe from this HTTPS page: current browsers can block that
  // as mixed content. Navigate the top-level portal page to the router's local
  // login trampoline; login.html then submits the short-lived credentials to
  // RouterOS, which releases access and follows the campaign destination.

  useEffect(() => {
    // Detect if we are inside an iframe
    try {
      const insideIframe = window.self !== window.top;
      setIsInIframe(insideIframe);
    } catch (e) {
      setIsInIframe(true);
    }
  }, []);

  // Camada 1 (retenção pós-check-in): depois do cadastro, o visitante vê a
  // campanha por até 10s antes de ir para o login da RB. É o único momento
  // com a atenção dele garantida: a internet ainda não foi liberada e o
  // navegador cativo (CNA) mantém a janela aberta. O botão de pular aparece
  // após 3s. Sem banner, sem cupom, sem demonstração e sem bloqueio, segue o
  // redirecionamento de 700ms de antes.
  //
  // Hold do cupom (04/12, decisão do Gabriel): com cupom configurado, a
  // tela segura como já faz com banner — sem isso, o redirecionamento de
  // 700ms deixava o código visível por menos de 1s, sem tempo de ler e
  // copiar. O hold só atrasa a exibição da tela de sucesso; a liberação do
  // Wi-Fi em si não muda (o redirecionamento continua automático).
  const hasOffer = !isDemo && !done.checkinBlocked && !!routerLoginUrl && portal.bannerUrls.length > 0;
  const hasHold = shouldHoldPortalSuccess({
    isDemo,
    checkinBlocked: !!done.checkinBlocked,
    hasBanner: portal.bannerUrls.length > 0,
    hasRouterLogin: !!routerLoginUrl,
    hasCoupon: !!portal.coupon,
  });
  // Hold só pelo cupom (sem banner): mostra a contagem e o botão de
  // continuar junto do bloco do cupom. Com banner, a contagem e o botão já
  // aparecem no bloco da oferta — não duplica.
  const hasCouponOnlyHold = hasHold && !hasOffer && !!portal.coupon;
  const [holdSecondsLeft, setHoldSecondsLeft] = useState(PORTAL_SUCCESS_HOLD_SECONDS);
  const goToRouter = useCallback(() => {
    if (routerLoginUrl) window.location.replace(routerLoginUrl);
  }, [routerLoginUrl]);
  // Continuar na hora (botão do hold): vai para o login do roteador quando
  // há um; senão, segue para o destino final da campanha.
  const continueNow = useCallback(() => {
    if (routerLoginUrl) {
      goToRouter();
      return;
    }
    if (finalRedirectUrl) window.location.replace(finalRedirectUrl);
  }, [routerLoginUrl, finalRedirectUrl, goToRouter]);

  useEffect(() => {
    if (!hasHold || holdSecondsLeft <= 0) return;
    const timer = window.setTimeout(() => setHoldSecondsLeft((current) => Math.max(0, current - 1)), 1000);
    return () => clearTimeout(timer);
  }, [hasHold, holdSecondsLeft]);

  useEffect(() => {
    if (isDemo || done.checkinBlocked || !routerLoginUrl) return;

    // The check-in was submitted by the visitor; from here on the RouterOS
    // authentication hand-off must be automatic, with no second tap required.
    // While the hold is running, this effect waits: the countdown
    // above drives the redirect when it reaches zero.
    if (hasHold && holdSecondsLeft > 0) return;
    const timer = window.setTimeout(() => {
      goToRouter();
    }, 700);

    return () => clearTimeout(timer);
  }, [done.checkinBlocked, isDemo, routerLoginUrl, hasHold, holdSecondsLeft, goToRouter]);

  useEffect(() => {
    // For MikroTik, RouterOS redirects only after FreeRADIUS accepts the
    // credential. Redirecting the portal page first could look like success
    // even though the device has not obtained Internet access.
    if (isDemo || !finalRedirectUrl || isInIframe || done.hotspotAccess) return;

    // Com cupom, segura a tela até a contagem zerar — o visitante precisa
    // de tempo para ler e copiar o código antes do redirecionamento.
    if (hasHold && holdSecondsLeft > 0) return;
    const timer = setTimeout(() => {
      // Use window.location.replace to prevent back-button loops and handle same-tab navigation
      window.location.replace(finalRedirectUrl);
    }, 3000);

    return () => clearTimeout(timer);
  }, [finalRedirectUrl, isDemo, isInIframe, done.hotspotAccess, hasHold, holdSecondsLeft]);

  const theme = portalTheme(portal.appearance);

  // O formulário (alto) some e entra a tela de sucesso (curta): a altura
  // do documento encolhe e a rolagem volta para o topo de repente — o
  // "sobe a tela" depois das caixas de seleção. Leva a vista para o topo
  // de propósito, na montagem, e o conteúdo centralizado (centerContent)
  // ocupa a tela sem vazio escuro embaixo.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  return (
    <PortalShell appearance={portal.appearance} centerContent>
      <Card className={`overflow-hidden ${theme.cardClass}`} style={theme.cardStyle}>
        <CardContent className="space-y-6 p-10 text-center">
          {hasOffer && holdSecondsLeft > 0 && (
            <div className="space-y-3">
              <BannerCarousel
                urls={portal.bannerUrls}
                alt={`Banner de ${portal.companyName}`}
                appearance={portal.appearance}
              />
              <p className="text-sm font-semibold text-[color:var(--portal-text)]">
                Aproveite a oferta — seu Wi-Fi libera em {holdSecondsLeft}s
              </p>
              {holdSecondsLeft <= 7 && (
                <Button
                  type="button"
                  variant="outline"
                  className="h-12 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)] transition-all hover:bg-[color:var(--portal-surface-alt)]"
                  onClick={goToRouter}
                >
                  <Wifi className="size-4" />
                  <span>Pular e conectar</span>
                </Button>
              )}
            </div>
          )}
          <div className="mx-auto flex size-20 items-center justify-center rounded-full bg-primary/10 ring-1 ring-primary/20">
            {done.checkinBlocked ? <ShieldCheck className="size-10 text-primary" /> : <CheckCircle2 className="size-10 text-primary" />}
          </div>

          <div className="space-y-3">
            <h1 className="font-display text-4xl font-bold tracking-tight text-[color:var(--portal-text)]">
              {isDemo
                ? "Check-in de demonstração"
                : done.checkinBlocked
                  ? "Limite de check-ins atingido"
                  : done.hotspotAccess
                    ? "Confirmando acesso..."
                    : "Check-in concluído!"}
            </h1>
            <p className="text-sm leading-relaxed text-[color:var(--portal-muted)]">
              {isDemo
                ? "Esta é uma simulação. Nenhum cadastro foi enviado e nenhuma conexão Wi-Fi foi liberada."
                : done.checkinBlocked
                  ? "Este dispositivo atingiu o limite de check-ins. Aguarde o prazo abaixo para tentar novamente."
                  : done.hotspotAccess
                    ? "Aguarde enquanto a rede autentica seu dispositivo e libera a conexão."
                    : done.hotspotRedirectUrl
                      ? "Seu cadastro foi registrado. Volte ao HotSpot para concluir a autenticação do Wi-Fi."
                      : "Pronto! Seu cadastro foi registrado."}
            </p>
          </div>

          <div className="rounded-2xl border border-[color:var(--portal-border)] bg-[color:var(--portal-surface-alt)] p-5 backdrop-blur-sm">
            <p className="text-base font-bold text-[color:var(--portal-text)]">
              {sameName ? portal.companyName : portal.name}
            </p>
            {!sameName && (
              <p className="mt-0.5 text-xs font-medium text-[color:var(--portal-muted)]">{portal.companyName}</p>
            )}
          </div>

          {/* Hold do cupom (04/12): com cupom e sem banner, a contagem e o
              botão de continuar aparecem junto do bloco do cupom — o
              visitante tem até 10s para ler e copiar o código antes de o
              Wi-Fi liberar. Com banner, a contagem já aparece no bloco da
              oferta acima. */}
          {hasCouponOnlyHold && holdSecondsLeft > 0 && (
            <div className="space-y-3">
              <p className="text-sm font-semibold text-[color:var(--portal-text)]">
                Guarde seu cupom — seu Wi-Fi libera em {holdSecondsLeft}s
              </p>
              {holdSecondsLeft <= 7 && (
                <Button
                  type="button"
                  variant="outline"
                  className="h-12 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)] transition-all hover:bg-[color:var(--portal-surface-alt)]"
                  onClick={continueNow}
                >
                  <Wifi className="size-4" />
                  <span>Continuar e conectar</span>
                </Button>
              )}
            </div>
          )}

          {/* Cupom pós-login (04/12): só aparece quando a campanha tem um
              código configurado — sem cupom, a tela de sucesso fica exatamente
              como hoje. Não aparece quando o check-in foi bloqueado pelo
              limite (não houve conexão liberada). Não é NPS/pesquisa: por
              decisão do debate, a satisfação fica na régua de WhatsApp. */}
          {!done.checkinBlocked && portal.coupon && <PortalCouponBlock coupon={portal.coupon} />}

          <div className="flex items-center justify-center gap-2 text-sm font-semibold text-primary">
            {/* Na demonstração o ponto pulsante parece um marcador solto antes
                do texto — some só aqui; no portal real ele continua como
                indicador de status ao lado do texto dinâmico. */}
            {!isDemo && <div className="size-1.5 animate-pulse rounded-full bg-primary" />}
            {isDemo
              ? "Próximo passo: destino configurado da campanha."
              : done.checkinBlocked
                ? remainingSeconds > 0 ? `Nova tentativa disponível em ${remainingLabel}` : "Você já pode tentar novamente."
                : done.hotspotAccess
                  ? "Seu acesso está sendo liberado automaticamente."
                  : done.connectionsCount === 0
                    ? "Sua internet foi liberada."
                    : done.connectionsCount === 1
                      ? "Primeiro acesso registrado."
                      : `Este é o seu ${done.connectionsCount}º acesso aqui.`}
          </div>

          {!done.checkinBlocked && finalRedirectUrl && (
            <div className="space-y-4 pt-4">
              {!isInIframe && !isDemo && (
                <div className="flex items-center justify-center gap-2 text-[10px] font-medium uppercase tracking-widest text-[color:var(--portal-muted)]">
                  Redirecionando...
                </div>
              )}

              {(isInIframe || isDemo) && (
                <div className="rounded-lg bg-primary/5 p-3 text-xs text-[color:var(--portal-muted)]">
                  {isDemo ? (
                    <>
                      Esta demonstração não abre sites externos automaticamente. Use o botão abaixo
                      para visitar {isSocial && finalRedirectUrl.includes("instagram.com") ? "o Instagram." : "o site configurado."}
                    </>
                  ) : (
                    <>
                      O{" "}
                      {isSocial
                        ? finalRedirectUrl.includes("instagram.com")
                          ? "Instagram"
                          : "Facebook"
                        : "site"}{" "}
                      não permite abertura automática dentro desta visualização. Clique abaixo para
                      continuar.
                    </>
                  )}
                </div>
              )}

              <Button
                asChild
                variant="outline"
                className="h-12 w-full gap-2 border-[color:var(--portal-border)] bg-transparent text-[color:var(--portal-text)] transition-all hover:bg-[color:var(--portal-surface-alt)]"
              >
                <a href={finalRedirectUrl} target="_blank" rel="noopener noreferrer">
                  {isSocial ? (
                    finalRedirectUrl.includes("instagram.com") ? (
                      <Instagram className="size-4 text-[#E4405F]" />
                    ) : (
                      <Facebook className="size-4 text-[#1877F2]" />
                    )
                  ) : (
                    <ExternalLink className="size-4 text-primary" />
                  )}
                  <span>
                    Continuar para{" "}
                    {isSocial
                      ? finalRedirectUrl.includes("instagram.com")
                        ? "Instagram"
                        : "Facebook"
                      : "Site"}
                  </span>
                  <ExternalLink className="size-3 opacity-50" />
                </a>
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="mt-8 flex flex-col items-center space-y-2 pb-10">
        <p className="text-[11px] text-[color:var(--portal-muted)]">
          Tecnologia <span className="font-bold text-[color:var(--portal-muted)]">Manos Tech</span>
        </p>
        {portal.resellerBrandName ? (
          <p className="text-[11px] text-[color:var(--portal-muted)]">
            Fornecido por{" "}
            <span className="font-bold text-[color:var(--portal-muted)]">
              {portal.resellerBrandName}
            </span>
          </p>
        ) : null}
      </div>
    </PortalShell>
  );
}

