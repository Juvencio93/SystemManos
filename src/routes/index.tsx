import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  ArrowUp,
  Check,
  CheckCircle2,
  Database,
  Gauge,
  Handshake,
  Lock,
  Megaphone,
  MessageCircle,
  PlugZap,
  RotateCcw,
  Scale,
  ShieldCheck,
  Tag,
  Timer,
  UserPlus,
  Wifi,
} from "lucide-react";
import logo from "@/assets/manos-tech-logo-institutional.png";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { openPreSaleChat, PreSaleForm } from "@/components/app/pre-sale-form";
import { CookieBanner } from "@/components/app/cookie-banner";
import { DashboardDemo } from "@/components/app/dashboard-demo";
import { LandingSegmentsCalculator } from "@/components/app/landing-segments-calculator";
import { WifiVisitantesDemo } from "@/components/app/wifi-visitantes-demo";
import { isFrameDocumentReady } from "@/lib/iframe-ready";

const SOCIAL_IMAGE_URL = new URL(logo, "https://manostech-system.com.br").toString();

const WHATSAPP_URL = `https://wa.me/5547997049730?text=${encodeURIComponent(
  "Olá! Quero saber como o ManosTech System pode funcionar no meu negócio.",
)}`;

function trackLandingCta(cta: string) {
  if (typeof window === "undefined") return;
  const detail = { event: "landing_cta_click", cta, path: window.location.pathname };
  window.dispatchEvent(new CustomEvent("manostech:landing-cta", { detail }));
  const dataLayer = (window as Window & { dataLayer?: unknown[] }).dataLayer;
  if (Array.isArray(dataLayer)) dataLayer.push(detail);
}

function ScrollReveal({
  children,
  className = "",
  delay = 0,
  immediate = false,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
  immediate?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(immediate);
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;

    const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const updateMotionPreference = () => setReducedMotion(motionPreference.matches);
    updateMotionPreference();
    motionPreference.addEventListener("change", updateMotionPreference);

    let frame = 0;
    const updateVisibility = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const bounds = node.getBoundingClientRect();
        // Revela uma só vez, assim que a seção entra na tela, e nunca
        // esconde de novo: o vaivém antigo deixava vãos pretos ao rolar.
        if (bounds.top < window.innerHeight * 0.95) setVisible(true);
      });
    };

    updateVisibility();
    // Capture scroll events from the document and nested scroll containers too.
    document.addEventListener("scroll", updateVisibility, { passive: true, capture: true });
    window.addEventListener("resize", updateVisibility);
    return () => {
      document.removeEventListener("scroll", updateVisibility, true);
      window.removeEventListener("resize", updateVisibility);
      motionPreference.removeEventListener("change", updateMotionPreference);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div
      ref={ref}
      className={`${reducedMotion ? "transition-none" : "transition-[opacity,transform] duration-500 ease-out"} ${
        visible ? "translate-y-0 opacity-100" : "translate-y-6 opacity-0"
      } ${className}`}
      style={{ transitionDelay: visible ? `${delay}ms` : "0ms" }}
    >
      {children}
    </div>
  );
}

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Seu Wi-Fi agora é seu melhor vendedor | ManosTech System" },
      {
        name: "description",
        content:
          "Teste 14 dias grátis: o Wi-Fi do seu negócio capta contatos de clientes, sem comprar equipamento e sem fidelidade. Instalação no mesmo dia.",
      },
      {
        property: "og:title",
        content: "Seu Wi-Fi agora é seu melhor vendedor | ManosTech System",
      },
      {
        property: "og:description",
        content:
          "Teste 14 dias grátis e transforme o Wi-Fi do seu negócio em contatos de clientes para chamar de volta no WhatsApp.",
      },
      { property: "og:type", content: "website" },
      { property: "og:image", content: SOCIAL_IMAGE_URL },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:image", content: SOCIAL_IMAGE_URL },
      { name: "theme-color", content: "#05080F" },
    ],
  }),
  component: SalesHomePage,
});

const FAQ_ITEMS = [
  {
    q: "Quanto custa por mês?",
    a: "Depende do tamanho do seu local. Você recebe a proposta sem compromisso e testa 14 dias grátis antes de pagar qualquer mensalidade.",
  },
  {
    q: "Preciso comprar equipamento?",
    a: "Não. O equipamento é nosso e fica com você enquanto for cliente. Se cancelar, a gente retira.",
  },
  {
    q: "Posso cancelar quando quiser?",
    a: "Sim. Sem multa e sem fidelidade.",
  },
  {
    q: "Preciso entender de tecnologia para usar?",
    a: "Não. A ManosTech foi desenvolvida para ser utilizada por quem administra o negócio, e a implantação é acompanhada pela equipe.",
  },
  {
    q: "O cliente vai ter dificuldade para se conectar?",
    a: "A experiência foi pensada para ser simples: o cliente acessa o Wi-Fi, encontra o portal personalizado do estabelecimento e segue para a internet.",
  },
  {
    q: "Posso usar a ManosTech em várias lojas?",
    a: "Sim. Para negócios com mais de uma unidade, a plataforma permite centralizar a operação e acompanhar as informações de forma organizada.",
  },
  {
    q: "Preciso investir em anúncios para me comunicar com meus clientes?",
    a: "Não necessariamente. A ManosTech permite utilizar a própria base construída através do Wi-Fi para ações de relacionamento. Anúncios pagos podem ser utilizados como uma estratégia complementar.",
  },
  {
    q: "E a privacidade dos clientes?",
    a: "Seu cliente autoriza na hora, só recebe oferta se marcar a caixinha e pode sair respondendo SAIR. Os dados ficam guardados para auditoria e você não precisa fazer nada. Os detalhes estão na Política de Privacidade.",
  },
  {
    q: "O que posso fazer com os contatos gerados?",
    a: "Você pode utilizar a base para criar ações de relacionamento e campanhas para pessoas que já tiveram contato com o seu estabelecimento.",
  },
  {
    q: "Meu roteador serve?",
    a: "Talvez. Se for compatível, reaproveitamos. Se não, instalamos um nosso.",
  },
  {
    q: "Quanto custa a instalação?",
    a: "O valor é avaliado caso a caso, conforme o local, e você sabe o valor antes de fechar. E só é cobrada se você continuar depois dos 14 dias grátis.",
  },
  {
    q: "Como funcionam os disparos de WhatsApp?",
    a: "Em breve, no plano Profissional. Você conecta o seu WhatsApp e paga a Meta direto, por mensagem. Só enviamos para quem aceitou receber.",
  },
];

const STEPS = [
  {
    num: "01",
    title: "O cliente se conecta",
    body: "Ao entrar no Wi-Fi, o cliente encontra um portal personalizado com a identidade do seu negócio.",
  },
  {
    num: "02",
    title: "Você conhece melhor seu público",
    body: "As conexões ajudam seu estabelecimento a construir uma base de contatos e entender melhor quem está passando pelo seu negócio.",
  },
  {
    num: "03",
    title: "Você cria relacionamento",
    body: "Com essa base, você pode criar campanhas e se comunicar com pessoas que já tiveram contato com sua marca.",
  },
  {
    num: "04",
    title: "Seu Wi-Fi continua trabalhando",
    body: "Em vez de cada visita terminar quando o cliente sai pela porta, você passa a ter uma oportunidade de continuar o relacionamento.",
  },
];

const SOLUCOES: {
  Icon: typeof UserPlus;
  title: string;
  body: string;
  badge?: string;
  hideLink?: boolean;
  featured?: boolean;
}[] = [
  {
    Icon: UserPlus,
    title: "Contatos de clientes",
    body: "Todo visitante vira contato na sua base, automaticamente.",
    featured: true,
  },
  {
    Icon: Megaphone,
    title: "Campanhas",
    body: "Banners e ofertas direto na tela de conexão do cliente.",
    featured: true,
  },
  {
    Icon: Database,
    title: "Sua lista de clientes",
    body: "Veja quem voltou, quem sumiu e quem é novo — sem planilha.",
  },
  {
    Icon: MessageCircle,
    title: "Disparos WhatsApp",
    body: "Fale com sua base direto no WhatsApp. Em breve, no plano Profissional.",
    badge: "Em breve",
    hideLink: true,
  },
];

function ScaledPortalFrame({
  src,
  title,
  viewportWidth,
  viewportHeight,
  className,
  eager = false,
}: {
  src: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  className: string;
  // Hero (acima da dobra): nasce iniciado e carrega direto com
  // autoplay=1 — um único carregamento, sem a troca de src.
  eager?: boolean;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [scale, setScale] = useState(1);
  const [started, setStarted] = useState(eager);
  const [loaded, setLoaded] = useState(false);

  // O formulário do portal JÁ VEM no HTML (SSR): esconder o "Carregando
  // portal…" assim que o documento do iframe estiver pronto (readyState
  // "interactive" = HTML lido, formulário visível) — NÃO esperar o onLoad,
  // que só dispara quando TODOS os recursos terminam (JS + imagens) e numa
  // conexão lenta esconde o formulário por dezenas de segundos. Teto de 10s
  // pra o overlay nunca ficar preso. O onLoad continua como rede de
  // segurança. Vale pros dois mockups (celular do hero e notebook).
  useEffect(() => {
    if (!started) return;
    const frame = iframeRef.current;
    if (!frame) return;
    if (isFrameDocumentReady(frame)) {
      setLoaded(true);
      return;
    }
    const timer = window.setInterval(() => {
      if (isFrameDocumentReady(frame)) {
        setLoaded(true);
        window.clearInterval(timer);
      }
    }, 100);
    const safety = window.setTimeout(() => setLoaded(true), 10000);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(safety);
    };
  }, [started, src]);

  useEffect(() => {
    const container = frameRef.current;
    if (!container) return;
    const updateScale = () => setScale(Math.min(container.clientWidth / viewportWidth, 1));
    updateScale();
    const observer = new ResizeObserver(updateScale);
    observer.observe(container);
    return () => observer.disconnect();
  }, [viewportWidth]);

  useEffect(() => {
    const container = frameRef.current;
    if (!container || started) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setStarted(true);
          observer.disconnect();
        }
      },
      // A phone viewport is taller than the browser viewport, so a higher
      // threshold could prevent its demo from ever starting.
      { threshold: 0 },
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, [started]);

  return (
    <div ref={frameRef} className={`relative overflow-hidden bg-[#05080F] ${className}`}>
      {started ? (
        <iframe
          ref={iframeRef}
          title={title}
          src={src}
          // O iframe só monta quando a demonstração entra na tela (ou
          // nasce montado no hero, com eager): UM único carregamento,
          // direto com autoplay=1. Antes ele nascia com autoplay=0 e
          // recarregava com autoplay=1 na chegada — 2 consultas ao
          // banco por visita. Enquanto não monta, só o "Carregando portal…" aparece.
          onLoad={() => setLoaded(true)}
          allow="autoplay; encrypted-media; picture-in-picture"
          // Sem allow-same-origin cruzado o Storage/CDN servindo o .mp4 do
          // banner pode ser recusado por CORS/mídia dentro do frame. Os dois
          // tokens juntos mantêm o documento na origem e permitem o vídeo.
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation"
          tabIndex={-1}
          className="absolute left-0 top-0 border-0 bg-[#05080F]"
          style={{
            width: viewportWidth,
            height: viewportHeight,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
          aria-hidden="true"
        />
      ) : null}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#05080F] transition-opacity duration-500 ${loaded ? "opacity-0" : "opacity-100"}`}
      >
        <img src={logo} alt="" className="size-12 rounded-full object-contain" />
        <p className="text-xs font-semibold tracking-wide text-slate-400">Carregando portal…</p>
      </div>
    </div>
  );
}

// Loop da demonstração disparado pelo SUCESSO (postMessage do iframe): o portal
// avisa a landing quando o check-in de demonstração chega na tela de sucesso,
// e a landing reinicia poucos segundos depois. Não depende do relógio nem do
// tempo de carregamento — com carga lenta ou rápida, o ciclo se repete para
// sempre. O intervalo antigo (ancorado no carregamento da página / na
// visibilidade) não se repetia de verdade: com carga lenta ele disparava antes
// da demonstração começar e a tela de sucesso ficava parada.
// Rede de segurança: se o sucesso não chegar em 90s (falha de carga, demo
// travada), reinicia assim mesmo. O recarregamento usa a mesma URL da
// demonstração, já em cache no navegador por 24h — não gera consulta ao banco.
function useDemoLoop({
  demoSlug,
  enabled,
  resetKey,
  onRestart,
}: {
  demoSlug: string;
  enabled: boolean;
  resetKey: number;
  onRestart: () => void;
}) {
  const restartTimer = useRef<number | null>(null);
  const scheduleRestart = useCallback(
    (ms: number) => {
      if (restartTimer.current !== null) window.clearTimeout(restartTimer.current);
      restartTimer.current = window.setTimeout(onRestart, ms);
    },
    [onRestart],
  );
  const clearRestartTimer = useCallback(() => {
    if (restartTimer.current !== null) {
      window.clearTimeout(restartTimer.current);
      restartTimer.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; slug?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type !== "manos-demo-success" || data.slug !== demoSlug) return;
      // Pausa na tela de sucesso para o visitante ver o resultado, e recomeça.
      scheduleRestart(5000);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      clearRestartTimer();
    };
  }, [enabled, demoSlug, scheduleRestart, clearRestartTimer]);

  useEffect(() => {
    if (!enabled) return;
    scheduleRestart(90000);
    return clearRestartTimer;
  }, [enabled, resetKey, scheduleRestart, clearRestartTimer]);
}

function NotebookCheckinDemo() {
  const [replay, setReplay] = useState(0);
  const restart = useCallback(() => setReplay((value) => value + 1), []);
  // Loop disparado pelo sucesso (useDemoLoop): o portal avisa quando o
  // check-in chega na tela de sucesso e a demonstração recomeça 5s depois,
  // ciclo após ciclo, para sempre. Sem botão manual: só o loop automático
  // (o botão "Reproduzir entrada fictícia" bagunçava o ciclo automático).
  useDemoLoop({ demoSlug: "demo-efraim", enabled: true, resetKey: replay, onRestart: restart });

  return (
    <div className="mx-auto w-full max-w-[820px] px-2">
      <div className="overflow-hidden rounded-t-[1rem] border border-b-0 border-white/10 bg-[#14171b] p-1.5 shadow-[0_24px_55px_rgba(0,0,0,.45)] sm:p-2">
        <div className="mx-auto mb-1.5 size-1 rounded-full bg-white/20" aria-hidden="true" />
        <div className="overflow-hidden rounded-[0.4rem] border border-white/[.06]">
          <div className="flex h-8 items-center justify-center border-b border-white/[.06] bg-[#0f1114] px-2.5">
            <span className="text-[9px] tracking-wide text-slate-400">manostech-system.com.br</span>
          </div>
          <ScaledPortalFrame
            src={`/portal/demo-efraim?autoplay=1&replay=${replay}`}
            title="Portal real da Padaria Efraim"
            viewportWidth={1366}
            viewportHeight={768}
            className="aspect-video"
          />
        </div>
      </div>
      <div className="relative mx-auto h-3 w-[104%] -translate-x-[2%] rounded-b-[0.7rem] border-x border-b border-white/[0.08] bg-[#23262b] shadow-[0_14px_28px_rgba(0,0,0,.35)]">
        <div className="mx-auto h-1.5 w-24 rounded-b-md bg-[#101214]" />
      </div>
    </div>
  );
}

function MobileBotecoDemo({ loop = false }: { loop?: boolean }) {
  const [replay, setReplay] = useState(0);
  const restart = useCallback(() => setReplay((value) => value + 1), []);
  // Loop disparado pelo sucesso (useDemoLoop), igual ao do notebook: o portal
  // avisa quando o check-in chega na tela de sucesso e a demonstração recomeça
  // 5s depois, ciclo após ciclo, para sempre. O intervalo antigo (35s, ancorado
  // no carregamento da página) não se repetia de verdade: com carga lenta ele
  // disparava antes da demonstração começar e a tela de sucesso ficava parada.
  useDemoLoop({ demoSlug: "demo-barao", enabled: loop, resetKey: replay, onRestart: restart });

  return (
    <div className="mx-auto w-full max-w-[340px] px-2">
      <div className="relative rounded-[2.9rem] border border-[#3a3d42] bg-[#17181a] p-[3px] shadow-[0_20px_50px_rgba(0,0,0,.5)] ring-1 ring-white/[0.06]">
        <span
          className="absolute -left-[2px] top-28 h-14 w-[3px] rounded-l bg-[#2a2d31]"
          aria-hidden="true"
        />
        <span
          className="absolute -right-[2px] top-36 h-20 w-[3px] rounded-r bg-[#2a2d31]"
          aria-hidden="true"
        />
        <div
          className="pointer-events-none absolute left-1/2 top-2.5 z-20 flex h-[16px] w-[68px] -translate-x-1/2 items-center justify-end rounded-full bg-black pr-2"
          aria-hidden="true"
        >
          <span
            className="size-[6px] rounded-full bg-[#16202b] ring-1 ring-white/10"
            aria-hidden="true"
          />
        </div>
        <ScaledPortalFrame
          src={`/portal/demo-barao?autoplay=1&replay=${replay}`}
          title="Portal real do Boteco do Barão"
          viewportWidth={390}
          viewportHeight={844}
          className="aspect-[390/844] rounded-[2.6rem]"
          eager
        />
        <div
          className="pointer-events-none absolute bottom-2.5 left-1/2 z-20 h-1 w-[80px] -translate-x-1/2 rounded-full bg-white/60"
          aria-hidden="true"
        />
      </div>
      {!loop ? (
        <button
          type="button"
          onClick={() => setReplay((value) => value + 1)}
          className="mt-4 w-full text-center text-xs font-semibold text-emerald-200 hover:text-white"
        >
          ↻ Reproduzir entrada fictícia
        </button>
      ) : null}
    </div>
  );
}

function SalesHomePage() {
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [profissionalAberto, setProfissionalAberto] = useState(false);

  useEffect(() => {
    let frame = 0;
    const updateVisibility = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        setShowBackToTop(window.scrollY > 600);
      });
    };

    updateVisibility();
    document.addEventListener("scroll", updateVisibility, { passive: true, capture: true });
    window.addEventListener("resize", updateVisibility);
    return () => {
      document.removeEventListener("scroll", updateVisibility, true);
      window.removeEventListener("resize", updateVisibility);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <main className="min-h-screen overflow-hidden bg-[#05080F] text-slate-100">
      <header className="sticky top-0 z-30 border-b border-white/[.08] bg-[#05080F]/92 backdrop-blur-xl">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-3 px-3 pt-3 sm:px-8">
          <Link
            to="/"
            aria-label="ManosTech System — início"
            className="flex items-center gap-2 sm:gap-3"
          >
            <img
              src={logo}
              alt="Manos Tech"
              width={44}
              height={44}
              className="h-9 w-9 rounded-full object-contain sm:h-11 sm:w-11"
            />
            <span className="font-display text-sm font-bold tracking-tight sm:text-lg">
              ManosTech <span className="hidden text-cyan-400 sm:inline">System</span>
            </span>
          </Link>
          <nav aria-label="Ações principais" className="flex items-center gap-1.5 sm:gap-3">
            <a
              href="/auth?modo=revenda"
              className="hidden text-sm font-semibold text-slate-300 transition hover:text-cyan-400 lg:block"
            >
              Sou Parceiro
            </a>
            <button
              type="button"
              aria-label="Preencher formulário e falar no WhatsApp"
              onClick={() => {
                trackLandingCta("header_formulario_whatsapp");
                openPreSaleChat();
              }}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-full border border-emerald-400/35 px-3 text-sm font-bold text-emerald-200 transition hover:bg-emerald-400 hover:text-slate-950 sm:px-4"
            >
              <MessageCircle className="size-4" aria-hidden="true" />
              <span className="hidden md:inline">Falar no WhatsApp</span>
            </button>
            <button
              type="button"
              onClick={() => {
                trackLandingCta("header_teste");
                openPreSaleChat();
              }}
              className="inline-flex min-h-10 items-center justify-center rounded-full bg-cyan-400 px-2.5 text-xs font-bold text-slate-950 transition hover:bg-cyan-300 sm:px-4 sm:text-sm"
            >
              <span className="sm:hidden">Testar grátis</span>
              <span className="hidden sm:inline">Testar 14 dias grátis</span>
            </button>
            <Link
              to="/auth"
              className="inline-flex min-h-10 items-center rounded-full border border-white/15 px-2.5 text-sm font-semibold transition hover:border-cyan-400 hover:bg-cyan-400 hover:text-slate-950 focus-visible:border-cyan-400 focus-visible:bg-cyan-400 focus-visible:text-slate-950 active:border-cyan-400 active:bg-cyan-400 active:text-slate-950 sm:px-4"
            >
              Entrar
            </Link>
          </nav>
          <nav
            aria-label="Seções da página"
            className="order-3 flex w-full gap-1 overflow-x-auto pb-2 pt-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {[
              ["Soluções", "#solucoes"],
              ["Portal", "#portais"],
              ["Calculadora", "#calculadora"],
              ["Planos", "#planos"],
              ["Dúvidas", "#duvidas"],
            ].map(([label, href]) => (
              <a
                key={href}
                href={href}
                className="shrink-0 rounded-full px-3 py-1.5 text-[13px] font-semibold text-slate-300 transition hover:bg-white/[.06] hover:text-cyan-300 focus-visible:outline-2 focus-visible:outline-cyan-300"
              >
                {label}
              </a>
            ))}
          </nav>
        </div>
      </header>

      <section className="relative isolate">
        <div className="mx-auto grid max-w-7xl items-center gap-12 px-5 pb-20 pt-16 sm:px-8 sm:pb-28 sm:pt-24 lg:grid-cols-[1.1fr_.9fr] lg:gap-16">
          <ScrollReveal className="h-full" immediate>
            <div>
              <h1 className="max-w-3xl font-display text-4xl font-semibold leading-[1.08] tracking-tight sm:text-5xl lg:text-6xl">
                Seu <span className="text-cyan-400">Wi-Fi</span> agora é seu melhor{" "}
                <span className="text-cyan-400">vendedor</span>.
              </h1>
              <p className="mt-6 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg">
                O <strong>Wi-Fi</strong> do seu estabelecimento deixa de ser só um favor e vira{" "}
                <strong>ferramenta de vendas</strong>: cada cliente que se conecta vira um contato
                na sua base.
              </p>
              <p className="mt-4 max-w-2xl text-base leading-7 text-slate-300 sm:text-lg">
                Para bares, padarias, lojas e eventos: você chama esse cliente de volta no WhatsApp,{" "}
                <strong>sem comprar equipamento e sem fidelidade</strong>.
              </p>
              <div className="mt-8 flex flex-col flex-wrap gap-3 sm:flex-row">
                <button
                  type="button"
                  onClick={() => {
                    trackLandingCta("hero_teste");
                    openPreSaleChat();
                  }}
                  className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-cyan-400 px-6 font-bold text-slate-950 transition hover:bg-cyan-300"
                >
                  Quero testar 14 dias grátis <ArrowRight className="size-4" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    trackLandingCta("hero_formulario_whatsapp");
                    openPreSaleChat();
                  }}
                  className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-emerald-400/40 px-6 font-bold text-emerald-100 transition hover:bg-emerald-400 hover:text-slate-950"
                >
                  <MessageCircle className="size-5" aria-hidden="true" />
                  Preencher e falar no WhatsApp
                </button>
              </div>
              <p className="mt-4 text-sm text-slate-300">
                14 dias grátis · Instalação no mesmo dia · Sem cartão · Cancele quando quiser
              </p>
              <a
                href="#portais"
                className="mt-3 inline-flex items-center gap-1 text-sm font-semibold text-cyan-300 transition hover:text-cyan-200"
              >
                Ver portal real <ArrowRight className="size-4" aria-hidden="true" />
              </a>
            </div>
          </ScrollReveal>

          <div className="h-full">
            <ScrollReveal className="h-full" delay={120} immediate>
              <p className="mb-4 flex items-center justify-center">
                <span className="inline-flex items-center gap-2 rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1.5 text-xs font-bold text-cyan-200">
                  Portal real do seu cliente
                </span>
              </p>
              <MobileBotecoDemo loop />
            </ScrollReveal>
          </div>
        </div>
      </section>

      <section id="solucoes" className="scroll-mt-32">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Soluções</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Tudo que o seu Wi-Fi pode fazer
            </h2>
            <p className="mt-4 max-w-2xl leading-7 text-slate-400">
              Cada solução trabalha sozinha — juntas, transformam visitantes em clientes.
            </p>
          </ScrollReveal>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {SOLUCOES.map(({ Icon, title, body, badge, hideLink, featured }, index) => (
              <ScrollReveal key={title} className="h-full lg:col-span-2" delay={(index % 4) * 80}>
                <article
                  className={`h-full rounded-2xl border p-5 transition-colors duration-200 sm:p-6 ${
                    featured
                      ? "border-cyan-400/40 bg-gradient-to-b from-cyan-400/[.08] to-[#0B1118] shadow-[0_0_50px_rgba(34,211,238,.10)] hover:border-cyan-400/60"
                      : "border-white/[.08] bg-[#0B1118] hover:border-cyan-400/40"
                  }`}
                >
                  <span
                    className="flex size-12 items-center justify-center rounded-xl bg-cyan-400/10 text-cyan-400"
                    aria-hidden="true"
                  >
                    <Icon className="size-6" />
                  </span>
                  <h3 className="mt-4 flex flex-wrap items-center gap-2 font-semibold">
                    {title}
                    {badge ? (
                      <span className="rounded-full border border-white/10 bg-white/[.04] px-2 py-0.5 text-[11px] font-semibold text-slate-300">
                        {badge}
                      </span>
                    ) : null}
                  </h3>
                  <p className="mt-2 text-sm leading-6 text-slate-400">{body}</p>
                  {hideLink ? null : (
                    <a
                      href="#como-funciona"
                      className="mt-3 inline-flex items-center gap-1 text-sm font-semibold text-cyan-400 hover:text-cyan-300"
                    >
                      Ver como funciona <ArrowRight className="size-4" aria-hidden="true" />
                    </a>
                  )}
                </article>
              </ScrollReveal>
            ))}
          </div>
        </div>
      </section>

      <section id="portais" className="scroll-mt-32 border-y border-white/[.07] bg-[#070D13]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Portal real</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Veja o que seu cliente encontra ao se conectar.
            </h2>
            <p className="mt-4 max-w-2xl leading-7 text-slate-400">
              Portal real. Não uma imagem de demonstração.
            </p>
          </ScrollReveal>
          <div className="mt-12 grid items-center gap-12 lg:grid-cols-[1.15fr_.85fr] lg:gap-14">
            <ScrollReveal className="min-w-0">
              <NotebookCheckinDemo />
            </ScrollReveal>
            <ScrollReveal delay={120}>
              <h3 className="text-xl font-semibold">Portal personalizado para cada negócio.</h3>
              <p className="mt-3 leading-7 text-slate-400">
                Seu cliente acessa o Wi-Fi e encontra uma experiência criada para a sua marca.
              </p>
              <h3 className="mt-8 text-xl font-semibold">Sua marca em movimento.</h3>
              <p className="mt-3 leading-7 text-slate-400">
                Vídeo de até 10 segundos com reprodução automática dentro do portal — antes da
                navegação começar.
              </p>
              <p className="mt-6 inline-flex items-center gap-2 text-xs text-slate-300">
                <span className="size-1.5 rounded-full bg-cyan-400" aria-hidden="true" />
                Vídeo automático · até 10s
              </p>
              <div className="mt-6">
                <a
                  href="https://manostech-system.com.br/portal/j788xmylocks"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-cyan-400 px-6 font-bold text-slate-950 transition hover:bg-cyan-300"
                >
                  Abrir portal real <ArrowRight className="size-4" aria-hidden="true" />
                </a>
              </div>
            </ScrollReveal>
          </div>
        </div>
      </section>

      <section className="border-y border-white/[.07] bg-[#070D13]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Painel</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              E você acompanha tudo pelo seu painel.
            </h2>
            <p className="mt-6 max-w-2xl text-base leading-7 text-slate-300">
              Com a ManosTech, as conexões do seu Wi-Fi deixam de ser apenas acessos à internet.
            </p>
            <p className="mt-4 max-w-2xl text-base leading-7 text-slate-300">
              Você passa a ter informações que ajudam a entender melhor o relacionamento dos
              clientes com o seu estabelecimento.
            </p>
            <p className="mt-8 max-w-2xl text-lg font-bold leading-7 sm:text-xl">
              Menos achismo. Mais informação para tomar decisões.
            </p>
          </ScrollReveal>
          <div className="mt-12">
            <DashboardDemo />
          </div>
          <p className="mt-6 text-center text-xs text-slate-400">
            Exemplo: um dia típico de movimento. Dados de demonstração.
          </p>
        </div>
      </section>

      <section id="controle" className="scroll-mt-32">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Controle</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Você controla o Wi-Fi dos seus visitantes.
            </h2>
            <p className="mt-6 max-w-2xl text-base leading-7 text-slate-300">
              No seu painel, você define as regras do Wi-Fi para visitantes — sem precisar chamar
              ninguém.
            </p>
          </ScrollReveal>
          <div className="mt-10 grid gap-4 sm:grid-cols-3">
            <ScrollReveal className="h-full">
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-cyan-400/40 sm:p-6">
                <Gauge className="size-6 text-cyan-400" aria-hidden="true" />
                <h3 className="mt-3 font-semibold">Velocidade por visitante</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  Defina a velocidade de download e upload que cada visitante usa — o suficiente
                  para navegar bem, sem sobrecarregar a sua internet.
                </p>
                <div className="mt-5 space-y-3" aria-hidden="true">
                  <div>
                    <p className="text-[11px] font-semibold text-slate-400">Download</p>
                    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-white/[.07]">
                      <div className="h-full w-[70%] rounded-full bg-cyan-400/70" />
                    </div>
                  </div>
                  <div>
                    <p className="text-[11px] font-semibold text-slate-400">Upload</p>
                    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-white/[.07]">
                      <div className="h-full w-[45%] rounded-full bg-cyan-400/70" />
                    </div>
                  </div>
                </div>
              </article>
            </ScrollReveal>
            <ScrollReveal className="h-full" delay={90}>
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-cyan-400/40 sm:p-6">
                <Timer className="size-6 text-cyan-400" aria-hidden="true" />
                <h3 className="mt-3 font-semibold">Tempo de conexão</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  Escolha quanto tempo dura cada conexão e quanto tempo parado encerra a sessão
                  automaticamente.
                </p>
                <div className="mt-5" aria-hidden="true">
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 flex-1 rounded-full bg-cyan-400/70" />
                    <span className="h-2 flex-1 rounded-full bg-cyan-400/70" />
                    <span className="h-2 flex-1 rounded-full bg-white/[.07]" />
                    <span className="h-2 flex-1 rounded-full bg-white/[.07]" />
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[11px] font-semibold text-slate-400">
                    <span>Check-in</span>
                    <span>Tempo de sessão</span>
                  </div>
                </div>
              </article>
            </ScrollReveal>
            <ScrollReveal className="h-full" delay={180}>
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-cyan-400/40 sm:p-6">
                <RotateCcw className="size-6 text-cyan-400" aria-hidden="true" />
                <h3 className="mt-3 font-semibold">Limite de reconexões</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  Defina quantas vezes o mesmo aparelho pode se conectar e por quanto tempo ele fica
                  bloqueado depois do limite.
                </p>
                <div className="mt-5 flex items-center gap-2" aria-hidden="true">
                  <span className="size-2.5 rounded-full bg-cyan-400/70" />
                  <span className="size-2.5 rounded-full bg-cyan-400/70" />
                  <span className="size-2.5 rounded-full bg-cyan-400/70" />
                  <span className="mx-1 h-px w-6 bg-white/15" />
                  <span className="flex size-6 items-center justify-center rounded-full border border-white/15 bg-white/[.04] text-slate-300">
                    <Lock className="size-3.5" />
                  </span>
                </div>
              </article>
            </ScrollReveal>
          </div>
          <div className="mt-4">
            <ScrollReveal>
              <WifiVisitantesDemo />
            </ScrollReveal>
          </div>
        </div>
      </section>

      <section id="como-funciona" className="scroll-mt-32">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">O que acontece?</p>
            <h2 className="mt-3 font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Como a ManosTech funciona?
            </h2>
          </ScrollReveal>
          <div className="relative mt-10">
            <div className="mb-6 hidden grid-cols-4 gap-4 lg:grid" aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="relative flex items-center">
                  <span className="size-3 shrink-0 rounded-full border-2 border-cyan-400 bg-[#05080F]" />
                  {i < 3 ? <span className="h-px flex-1 bg-cyan-400/30" /> : null}
                </div>
              ))}
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {STEPS.map(({ num, title, body }, index) => (
                <ScrollReveal key={title} className="h-full" delay={(index % 4) * 80}>
                  <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 sm:p-6">
                    <p className="font-display text-4xl font-bold tabular-nums text-cyan-400">
                      {num}
                    </p>
                    <h3 className="mt-3 font-semibold">{title}</h3>
                    <p className="mt-2 text-sm leading-6 text-slate-400">{body}</p>
                  </article>
                </ScrollReveal>
              ))}
            </div>
          </div>
        </div>
      </section>

      <LandingSegmentsCalculator />

      <section id="equipamento" className="scroll-mt-32 border-y border-white/[.07] bg-[#070D13]">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Equipamento</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Você não compra equipamento nenhum
            </h2>
            <div className="mt-6 max-w-2xl rounded-2xl border border-cyan-400/40 bg-gradient-to-b from-cyan-400/[.08] to-[#0B1118] p-5 shadow-[0_0_50px_rgba(34,211,238,.10)] sm:p-6">
              <p>
                <span className="inline-flex items-center gap-2 rounded-full bg-cyan-400 px-3 py-1 text-xs font-bold text-slate-950">
                  Equipamento incluso
                </span>
              </p>
              <p className="mt-4 leading-7 text-slate-300">
                A gente leva e instala tudo. O equipamento é nosso e fica com você enquanto for
                cliente. Se cancelar, a gente retira.
              </p>
            </div>
          </ScrollReveal>
          <div className="mt-10 grid gap-4 sm:grid-cols-3">
            {[
              {
                num: "01",
                title: "A gente instala",
                body: "Instalamos um equipamento nosso, ligado à internet que você já tem.",
              },
              {
                num: "02",
                title: "Seu roteador pode servir",
                body: "Se o seu roteador servir, reaproveitamos. Se o do provedor for bloqueado, instalamos um segundo equipamento nosso.",
              },
              {
                num: "03",
                title: "No mesmo dia",
                body: "No mesmo dia o Wi-Fi já capta contatos.",
              },
            ].map(({ num, title, body }, index) => (
              <ScrollReveal key={title} className="h-full" delay={(index % 3) * 80}>
                <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 sm:p-6">
                  <p className="text-[11px] font-semibold text-slate-400">{num}</p>
                  <h3 className="mt-1 font-semibold">{title}</h3>
                  <p className="mt-2 text-sm leading-6 text-slate-400">{body}</p>
                </article>
              </ScrollReveal>
            ))}
          </div>
          <ScrollReveal>
            <p className="mt-8 text-base leading-7 text-slate-300">
              <strong>Instalação avaliada caso a caso</strong>, com visita, configuração e portal
              com a sua marca. O valor é combinado com você antes de fechar.
            </p>
          </ScrollReveal>
        </div>
      </section>

      <section id="planos" className="scroll-mt-32">
        <div className="mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Planos</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Dois planos para o seu momento
            </h2>
            <p className="mt-4 max-w-2xl leading-7 text-slate-400">
              Sem fidelidade. Peça uma proposta e receba o valor para o seu negócio.
            </p>
          </ScrollReveal>
          <div className="mx-auto mt-10 grid max-w-4xl items-start gap-4 md:grid-cols-2">
            <ScrollReveal>
              <article className="flex flex-col rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 sm:p-6">
                <h3 className="font-semibold">Essencial</h3>
                <p className="mt-3 text-sm leading-6 text-slate-400">
                  Para 1 estabelecimento que quer captar contatos e organizar sua lista de clientes.
                </p>
                <ul className="mt-5 flex-1 space-y-2.5 text-sm leading-6 text-slate-300">
                  {[
                    "Portal com a sua marca",
                    "Contatos de clientes",
                    "Sua lista de clientes",
                    "Controle do Wi-Fi (velocidade e tempo de conexão)",
                    "Painel simples",
                    "Suporte no WhatsApp",
                    "1 estabelecimento",
                  ].map((feature) => (
                    <li key={feature} className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      {feature}
                    </li>
                  ))}
                  <li className="flex items-start gap-2">
                    <span
                      className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                      aria-hidden="true"
                    >
                      <Check className="size-3.5 text-cyan-300" />
                    </span>
                    Equipamento incluso
                  </li>
                </ul>
                <button
                  type="button"
                  onClick={() => {
                    trackLandingCta("plano_essencial_teste");
                    openPreSaleChat();
                  }}
                  className="mt-6 inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-white/15 px-6 font-semibold text-white transition hover:border-white/35"
                >
                  Quero testar 14 dias grátis <ArrowRight className="size-4" />
                </button>
              </article>
            </ScrollReveal>
            <ScrollReveal delay={90} className="md:-translate-y-2">
              <div className="h-full rounded-2xl bg-gradient-to-b from-cyan-400/70 via-cyan-400/30 to-cyan-400/10 p-px shadow-[0_20px_60px_rgba(34,211,238,.12)]">
                <article
                  className="group relative flex h-full cursor-pointer flex-col rounded-2xl bg-[#0B1118] p-5 transition duration-200 sm:p-6"
                  onClick={() => setProfissionalAberto((aberto) => !aberto)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setProfissionalAberto((aberto) => !aberto);
                    }
                  }}
                  tabIndex={0}
                  role="button"
                  aria-expanded={profissionalAberto}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">Profissional</h3>
                    <span className="rounded-full bg-cyan-400 px-2.5 py-0.5 text-[11px] font-bold text-slate-950">
                      Mais completo
                    </span>
                  </div>
                  <p className="mt-3 text-sm leading-6 text-slate-400">
                    Para quem quer, além disso, preparar campanhas no WhatsApp e banners do negócio.
                  </p>
                  <ul className="mt-5 flex-1 space-y-2.5 text-sm leading-6 text-slate-300">
                    <li className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      Tudo do Essencial
                    </li>
                    <li className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      Envios pelo WhatsApp (em breve)
                    </li>
                    <li className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      Estrutura completa de envio: só quem autorizou recebe, com histórico
                    </li>
                    <li className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      Geração de imagens para banner
                    </li>
                    <li className="flex items-start gap-2">
                      <span
                        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-cyan-400/15"
                        aria-hidden="true"
                      >
                        <Check className="size-3.5 text-cyan-300" />
                      </span>
                      Sem cota inclusa: você paga a Meta direto, por mensagem enviada
                    </li>
                  </ul>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      trackLandingCta("plano_profissional_teste");
                      openPreSaleChat();
                    }}
                    className="mt-6 inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-cyan-400 px-6 font-bold text-slate-950 transition hover:bg-cyan-400"
                  >
                    Quero testar 14 dias grátis <ArrowRight className="size-4" />
                  </button>
                  <div
                    className={`grid transition-[grid-template-rows] duration-500 ease-out ${profissionalAberto ? "grid-rows-[1fr]" : "grid-rows-[0fr] group-hover:grid-rows-[1fr]"}`}
                  >
                    <div className="overflow-hidden">
                      <div className="mt-4 space-y-2.5 border-t border-white/[.08] pt-4 text-sm leading-6 text-slate-300">
                        <p>
                          <strong className="text-white">Disparo:</strong> você escreve a mensagem e
                          escolhe quem recebe — só quem autorizou. O envio vai no ritmo certo, com
                          histórico de quem recebeu e de quem pediu pra não receber mais.
                        </p>
                        <p>
                          <strong className="text-white">Imagens:</strong> as imagens dos banners
                          são geradas com a cara do seu negócio, sem você precisar de designer.
                        </p>
                      </div>
                    </div>
                  </div>
                </article>
              </div>
            </ScrollReveal>
          </div>
          <ScrollReveal>
            <p className="mx-auto mt-8 max-w-4xl text-xs leading-5 text-slate-400">
              Instalação avaliada caso a caso. Equipamento incluso enquanto for cliente. 14 dias
              grátis, sem fidelidade, cancela quando quiser. Envios pelo WhatsApp (plano
              Profissional, em breve): os envios são cobrados pela Meta diretamente no cartão do
              cliente, por mensagem (valor definido pela Meta e pode mudar). A ManosTech não cobra
              por mensagem enviada.
            </p>
          </ScrollReveal>
        </div>
      </section>

      <section
        id="parceiros"
        className="relative scroll-mt-32 overflow-hidden border-y border-white/[.07] bg-[#070D13]"
      >
        <div
          className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,rgba(255,255,255,0.035)_1px,transparent_1px),linear-gradient(to_bottom,rgba(255,255,255,0.035)_1px,transparent_1px)] bg-[size:44px_44px] [mask-image:radial-gradient(ellipse_at_center,black_30%,transparent_75%)]"
          aria-hidden="true"
        />
        <div className="relative mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <p className="text-xs font-semibold text-slate-400">Para parceiros</p>
            <h2 className="mt-3 max-w-3xl font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Para Técnicos de TI, Provedores e Integradores
            </h2>
            <p className="mt-6 max-w-2xl text-base leading-7 text-slate-300">
              Você instala internet e redes nos seus clientes? A ManosTech vira mais um serviço no
              seu portfólio — sem você precisar criar nada do zero.
            </p>
          </ScrollReveal>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-2">
            <ScrollReveal className="h-full">
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-emerald-400/40 sm:p-6">
                <span
                  className="flex size-12 items-center justify-center rounded-xl bg-emerald-400/10 text-emerald-400"
                  aria-hidden="true"
                >
                  <PlugZap className="size-6" />
                </span>
                <h3 className="mt-4 font-semibold">Kit MikroTik plug &amp; play</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  A configuração do roteador é gerada automaticamente, já testada antes e depois da
                  instalação, com checagem de saúde e atualização remota. Você pluga, o sistema
                  cuida do resto.
                </p>
              </article>
            </ScrollReveal>
            <ScrollReveal className="h-full" delay={80}>
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-emerald-400/40 sm:p-6">
                <span
                  className="flex size-12 items-center justify-center rounded-xl bg-emerald-400/10 text-emerald-400"
                  aria-hidden="true"
                >
                  <ShieldCheck className="size-6" />
                </span>
                <h3 className="mt-4 font-semibold">Isolamento total do caixa</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  A rede dos visitantes fica separada da rede interna: o caixa e o sistema de vendas
                  nunca ficam no mesmo caminho da internet dos clientes.
                </p>
              </article>
            </ScrollReveal>
            <ScrollReveal className="h-full" delay={160}>
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-emerald-400/40 sm:p-6">
                <span
                  className="flex size-12 items-center justify-center rounded-xl bg-emerald-400/10 text-emerald-400"
                  aria-hidden="true"
                >
                  <Scale className="size-6" />
                </span>
                <h3 className="mt-4 font-semibold">Privacidade e lei em dia</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  O visitante autoriza o contato na hora, pode sair quando quiser respondendo SAIR,
                  e tudo fica registrado para auditoria.
                </p>
              </article>
            </ScrollReveal>
            <ScrollReveal className="h-full" delay={240}>
              <article className="h-full rounded-2xl border border-white/[.08] bg-[#0B1118] p-5 transition-colors duration-200 hover:border-emerald-400/40 sm:p-6">
                <span
                  className="flex size-12 items-center justify-center rounded-xl bg-emerald-400/10 text-emerald-400"
                  aria-hidden="true"
                >
                  <Handshake className="size-6" />
                </span>
                <h3 className="mt-4 font-semibold">Painel próprio de revenda</h3>
                <p className="mt-2 text-sm leading-6 text-slate-400">
                  Sua carteira de clientes num só lugar, créditos comprados via PIX, e liberdade
                  para definir sua mensalidade e taxa de instalação.
                </p>
              </article>
            </ScrollReveal>
          </div>
          <ScrollReveal>
            <div className="mt-10 flex flex-col items-start gap-3 sm:flex-row sm:items-center">
              <a
                href="/auth?modo=revenda"
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-cyan-400 px-6 font-bold text-slate-950 transition hover:bg-cyan-400"
              >
                Quero ser Parceiro / Revendedor <ArrowRight className="size-4" />
              </a>
              <p className="text-sm text-slate-400">Cadastre-se grátis e comece quando quiser.</p>
            </div>
          </ScrollReveal>
        </div>
      </section>

      <section id="duvidas" className="scroll-mt-32">
        <div className="mx-auto max-w-4xl px-5 py-16 sm:px-8 sm:py-20">
          <ScrollReveal>
            <div className="max-w-3xl">
              <p className="text-xs font-semibold text-slate-400">Perguntas frequentes</p>
              <h2 className="mt-3 font-display text-3xl font-semibold tracking-tight sm:text-4xl">
                Dúvidas comuns
              </h2>
            </div>
            <Accordion type="multiple" defaultValue={["faq-0", "faq-1", "faq-2"]} className="mt-10">
              {FAQ_ITEMS.map((item, index) => (
                <AccordionItem key={item.q} value={`faq-${index}`} className="border-white/[.08]">
                  <AccordionTrigger className="min-h-14 py-5 text-left text-base font-semibold text-slate-100 hover:text-cyan-400">
                    {item.q}
                  </AccordionTrigger>
                  <AccordionContent className="text-sm leading-7 text-slate-300">
                    {item.a}
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
            <script
              type="application/ld+json"
              dangerouslySetInnerHTML={{
                __html: JSON.stringify({
                  "@context": "https://schema.org",
                  "@type": "FAQPage",
                  mainEntity: FAQ_ITEMS.map((f) => ({
                    "@type": "Question",
                    name: f.q,
                    acceptedAnswer: { "@type": "Answer", text: f.a },
                  })),
                }),
              }}
            />
          </ScrollReveal>
        </div>
      </section>

      <section className="relative overflow-hidden border-t border-white/[.07] bg-[#070D13]">
        <div
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(34,211,238,0.14),transparent_65%)]"
          aria-hidden="true"
        />
        <div className="relative mx-auto max-w-7xl px-5 py-16 text-center sm:px-8 sm:py-20">
          <ScrollReveal>
            <h2 className="font-display text-3xl font-semibold tracking-tight sm:text-4xl">
              Seu cliente já está entrando pela porta.
            </h2>
            <p className="mt-3 text-xl font-semibold leading-8 sm:text-2xl">
              Agora faça o Wi-Fi trazer ele de volta.
            </p>
            <p className="mx-auto mt-6 max-w-2xl text-base leading-7 text-slate-300">
              Transforme o Wi-Fi do seu estabelecimento em uma ferramenta de relacionamento,
              inteligência e vendas.
            </p>
            <p className="mx-auto mt-4 max-w-2xl text-sm font-semibold leading-6 text-cyan-100">
              14 dias grátis · Instalação no mesmo dia · Equipamento incluso · Sem cartão · Sem
              fidelidade
            </p>
            <div className="mt-8 flex flex-col flex-wrap items-center justify-center gap-3 sm:flex-row">
              <button
                type="button"
                onClick={() => {
                  trackLandingCta("cta_final_teste");
                  openPreSaleChat();
                }}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-cyan-400 px-6 font-bold text-slate-950 transition hover:bg-cyan-300"
              >
                Quero testar 14 dias grátis <ArrowRight className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  trackLandingCta("cta_final_formulario_whatsapp");
                  openPreSaleChat();
                }}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-white/15 px-6 font-semibold text-white transition hover:border-white/35"
              >
                Preencher e falar no WhatsApp <ArrowRight className="size-4" />
              </button>
            </div>
          </ScrollReveal>
        </div>
      </section>

      {showBackToTop ? (
        <button
          type="button"
          onClick={() =>
            window.scrollTo({
              top: 0,
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                ? "auto"
                : "smooth",
            })
          }
          aria-label="Subir ao topo"
          title="Subir ao topo"
          className="fixed bottom-5 left-5 z-[150] grid size-14 place-items-center rounded-full border border-cyan-200/25 bg-[#0B1118] text-cyan-100 shadow-[0_12px_40px_rgba(0,0,0,.38)] transition duration-200 hover:-translate-y-0.5 hover:border-cyan-400 hover:bg-cyan-400 hover:text-slate-950 focus-visible:border-cyan-400 focus-visible:bg-cyan-400 focus-visible:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-200 active:border-cyan-400 active:bg-cyan-400 active:text-slate-950 sm:bottom-6 sm:left-6"
        >
          <ArrowUp className="size-5" aria-hidden="true" />
        </button>
      ) : null}

      <PreSaleForm />

      <CookieBanner />

      <ScrollReveal>
        <footer className="mx-auto flex max-w-7xl flex-col gap-4 px-5 py-8 text-xs text-slate-400 sm:px-8 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-3">
            <img src={logo} alt="" className="size-8 rounded-full object-contain" />
            <span>© {new Date().getFullYear()} Manos Tech Solução em Marketing</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link className="transition hover:text-slate-300" to="/termos-de-uso">
              Termos de uso
            </Link>
            <Link className="transition hover:text-slate-300" to="/politica-de-privacidade">
              Privacidade
            </Link>
            <Link className="transition hover:text-slate-300" to="/direitos-do-titular">
              Direitos do titular
            </Link>
            <Link className="transition hover:text-slate-300" to="/reembolso">
              Reembolso
            </Link>
            <Link className="transition hover:text-slate-300" to="/cookies">
              Cookies
            </Link>
            <a
              className="transition hover:text-slate-300"
              href={WHATSAPP_URL}
              target="_blank"
              rel="noreferrer"
            >
              WhatsApp: (47) 99704-9730
            </a>
            <a
              className="transition hover:text-slate-300"
              href="mailto:contato@manostech-system.com.br"
            >
              contato@manostech-system.com.br
            </a>
            <Link className="transition hover:text-slate-300" to="/auth">
              Entrar no sistema
            </Link>
            <a className="transition hover:text-slate-300" href="/auth?modo=revenda">
              Área do Parceiro / Revenda
            </a>
          </div>
        </footer>
      </ScrollReveal>
    </main>
  );
}
