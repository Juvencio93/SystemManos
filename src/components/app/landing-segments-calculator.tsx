import { ArrowRight, Beer, Check, Croissant, Store, Ticket } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { openPreSaleChat } from "@/components/app/pre-sale-form";
import {
  LANDING_SEGMENTS,
  LANDING_SEGMENT_ORDER,
  buildLandingPreSaleSummary,
  calculateLandingContacts,
  formatLandingNumber,
  type LandingSegmentId,
} from "@/lib/landing-segments";

const SEGMENT_ICONS = {
  bar: Beer,
  padaria: Croissant,
  loja: Store,
  eventos: Ticket,
} satisfies Record<LandingSegmentId, typeof Beer>;

const SCENE_CAPTIONS = [
  "1 de 4 · cliente conecta no portal",
  "2 de 4 · deixa o contato com autorização",
  "3 de 4 · contato entra na sua lista",
  "4 de 4 · você prepara o retorno",
];

function rangeBackground(value: number, min: number, max: number) {
  const percent = ((value - min) / (max - min)) * 100;
  return `linear-gradient(90deg, #22d3ee ${percent}%, rgba(255,255,255,.12) ${percent}%)`;
}

function CalculatorControl({
  id,
  label,
  output,
  min,
  max,
  step,
  value,
  minLabel,
  maxLabel,
  onChange,
}: {
  id: string;
  label: string;
  output: string;
  min: number;
  max: number;
  step: number;
  value: number;
  minLabel: string;
  maxLabel: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="mb-6">
      <div className="mb-3 flex items-center justify-between gap-4">
        <label htmlFor={id} className="text-[15px] font-bold text-white">
          {label}
        </label>
        <output
          htmlFor={id}
          className="min-w-[76px] rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1.5 text-center font-extrabold tabular-nums text-cyan-200"
        >
          {output}
        </output>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="landing-segment-range h-2 w-full cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 focus-visible:ring-offset-4 focus-visible:ring-offset-[#0B1118]"
        style={{ background: rangeBackground(value, min, max) }}
      />
      <div className="mt-2 flex justify-between text-xs tabular-nums text-slate-500">
        <span>{minLabel}</span>
        <span>{maxLabel}</span>
      </div>
    </div>
  );
}

export function LandingSegmentsCalculator() {
  const [segmentId, setSegmentId] = useState<LandingSegmentId>("bar");
  const segment = LANDING_SEGMENTS[segmentId];
  const [movement, setMovement] = useState(segment.calculator.movement);
  const [frequency, setFrequency] = useState(segment.calculator.frequency);
  const [adhesion, setAdhesion] = useState(25);
  const [scene, setScene] = useState(0);
  const [paused, setPaused] = useState(false);
  const [inView, setInView] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);

  const result = useMemo(
    () => calculateLandingContacts(movement, frequency, adhesion),
    [movement, frequency, adhesion],
  );
  const [displayedResult, setDisplayedResult] = useState(result);
  const displayedResultRef = useRef(result);

  useEffect(() => {
    const node = sectionRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setInView(Boolean(entry?.isIntersecting)),
      { threshold: 0.12 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(preference.matches);
    update();
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!inView || paused || reducedMotion) return;
    const timer = window.setInterval(() => {
      setScene((current) => (current + 1) % SCENE_CAPTIONS.length);
    }, 2600);
    return () => window.clearInterval(timer);
  }, [inView, paused, reducedMotion, segmentId]);

  useEffect(() => {
    if (reducedMotion) {
      displayedResultRef.current = result;
      setDisplayedResult(result);
      return;
    }
    const start = displayedResultRef.current;
    const started = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const progress = Math.min((now - started) / 420, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const next = start + (result - start) * eased;
      displayedResultRef.current = next;
      setDisplayedResult(next);
      if (progress < 1) frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [result, reducedMotion]);

  function selectSegment(nextId: LandingSegmentId) {
    const next = LANDING_SEGMENTS[nextId];
    setSegmentId(nextId);
    setMovement(next.calculator.movement);
    setFrequency(next.calculator.frequency);
    setAdhesion(25);
    setScene(0);
  }

  const sectionStyle = {
    "--segment-accent": segment.accent,
    "--segment-accent-2": segment.accent2,
  } as CSSProperties;

  const sceneClass = (index: number) =>
    `absolute inset-0 flex flex-col px-[18px] pb-[54px] pt-[52px] transition-[opacity,transform] duration-500 ${
      scene === index
        ? "pointer-events-auto translate-x-0 scale-100 opacity-100"
        : "pointer-events-none translate-x-[18px] scale-[.985] opacity-0"
    }`;

  return (
    <section
      ref={sectionRef}
      id="segmentos"
      className="relative scroll-mt-20 overflow-hidden border-y border-white/[.07] bg-[#070D13]"
      style={sectionStyle}
      aria-labelledby="segmentos-title"
    >
      <style>{`
        .landing-segment-range::-webkit-slider-thumb {
          width: 26px; height: 26px; appearance: none; border: 4px solid #082f3a;
          border-radius: 999px; background: #fff;
          box-shadow: 0 8px 22px rgba(0,0,0,.36), 0 0 0 5px rgba(34,211,238,.16);
        }
        .landing-segment-range::-moz-range-thumb {
          width: 18px; height: 18px; border: 4px solid #082f3a; border-radius: 999px;
          background: #fff; box-shadow: 0 8px 22px rgba(0,0,0,.36), 0 0 0 5px rgba(34,211,238,.16);
        }
        .landing-segment-progress { animation: landing-segment-progress 2.6s linear forwards; }
        .landing-segment-caret { animation: landing-segment-caret 1s steps(1) infinite; }
        @keyframes landing-segment-progress { from { width: 0; } to { width: 100%; } }
        @keyframes landing-segment-caret { 50% { opacity: 0; } }
        @media (prefers-reduced-motion: reduce) {
          .landing-segment-progress, .landing-segment-caret { animation: none; }
        }
      `}</style>
      <div
        className="pointer-events-none absolute inset-0 opacity-80"
        aria-hidden="true"
        style={{
          background:
            "radial-gradient(circle at 16% 0%, color-mix(in srgb, var(--segment-accent) 15%, transparent), transparent 34rem), radial-gradient(circle at 90% 10%, rgba(34,211,238,.13), transparent 30rem)",
        }}
      />
      <div className="relative mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
        <div className="grid items-end gap-8 lg:grid-cols-[minmax(0,1fr)_auto]">
          <div>
            <p className="text-xs font-semibold text-cyan-300">Para quem é</p>
            <h2
              id="segmentos-title"
              className="mt-3 max-w-3xl font-display text-4xl font-semibold tracking-tight sm:text-5xl"
            >
              Veja{" "}
              <span className="text-[var(--segment-accent)] transition-colors duration-300">
                {segment.headline}
              </span>{" "}
              como o Wi-Fi vira contato
            </h2>
            <p className="mt-4 max-w-2xl leading-7 text-slate-400">
              Escolha o tipo de negócio, veja o caminho do cliente em poucos segundos e calcule
              quantos contatos o seu movimento pode gerar.
            </p>
          </div>
          <p className="max-w-[250px] rounded-2xl border border-white/[.08] bg-[#0B1118]/80 p-4 text-sm leading-6 text-slate-400">
            <strong className="text-white">Loop curto, sem som:</strong> portal, contato, lista e
            retorno — só a aba aberta carrega.
          </p>
        </div>

        <div
          className="mt-8 grid grid-cols-2 gap-2 rounded-[20px] border border-white/[.08] bg-[#05080F]/80 p-2 lg:grid-cols-4"
          role="group"
          aria-label="Escolher segmento"
        >
          {LANDING_SEGMENT_ORDER.map((id) => {
            const item = LANDING_SEGMENTS[id];
            const Icon = SEGMENT_ICONS[id];
            const selected = id === segmentId;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                onClick={() => selectSegment(id)}
                className={`flex min-h-[54px] items-center gap-2.5 rounded-[14px] border px-3.5 text-left font-extrabold transition focus-visible:outline-2 focus-visible:outline-cyan-300 sm:justify-center ${
                  selected
                    ? "border-[color-mix(in_srgb,var(--segment-accent)_55%,transparent)] bg-[color-mix(in_srgb,var(--segment-accent)_16%,#0B1118)] text-white"
                    : "border-transparent text-slate-400 hover:bg-white/[.045] hover:text-white"
                }`}
              >
                <Icon className="size-5 shrink-0" aria-hidden="true" />
                <span className="leading-tight">
                  {item.label}
                  <small className="block text-[11px] font-semibold opacity-70">
                    {item.tabHint}
                  </small>
                </span>
              </button>
            );
          })}
        </div>

        <div className="mt-4 grid items-stretch gap-4 xl:grid-cols-[minmax(0,1.12fr)_minmax(360px,.88fr)]">
          <article className="overflow-hidden rounded-[24px] border border-white/[.08] bg-[#0B1118] shadow-[0_28px_80px_rgba(0,0,0,.28)]">
            <div className="flex flex-col-reverse gap-8 p-6 sm:grid sm:grid-cols-[minmax(0,1fr)_292px] sm:items-center sm:gap-6 sm:p-[30px]">
              <div className="min-w-0">
                <span className="inline-flex items-center gap-2 rounded-full border border-[color-mix(in_srgb,var(--segment-accent)_42%,transparent)] bg-[color-mix(in_srgb,var(--segment-accent)_12%,transparent)] px-3 py-1.5 text-[13px] font-extrabold text-[color-mix(in_srgb,var(--segment-accent)_72%,white)]">
                  <span className="size-2 rounded-full bg-[var(--segment-accent)] shadow-[0_0_18px_var(--segment-accent)]" />
                  {segment.kicker}
                </span>
                <h3 className="mt-5 font-display text-[34px] font-semibold leading-[1.08] tracking-tight sm:text-[40px]">
                  {segment.title}
                </h3>
                <p className="mt-4 leading-7 text-slate-400">{segment.body}</p>
                <ol className="mt-7 grid gap-3">
                  {segment.steps.map((step, index) => (
                    <li
                      key={step.title}
                      className="grid grid-cols-[38px_minmax(0,1fr)] items-start gap-3.5 rounded-2xl border border-white/[.07] bg-white/[.025] p-4"
                    >
                      <span className="grid size-[38px] place-items-center rounded-xl bg-[color-mix(in_srgb,var(--segment-accent)_18%,#0B1118)] font-black text-[color-mix(in_srgb,var(--segment-accent)_78%,white)]">
                        {index + 1}
                      </span>
                      <span>
                        <strong className="block text-[15px] text-white">{step.title}</strong>
                        <span className="mt-0.5 block text-sm leading-6 text-slate-400">
                          {step.body}
                        </span>
                      </span>
                    </li>
                  ))}
                </ol>
                <p className="mt-5 text-[13px] leading-6 text-slate-500">{segment.exampleNote}</p>
              </div>

              <div className="flex justify-center">
                <div
                  className="relative aspect-[9/18.7] w-[min(292px,88vw)] rounded-[42px] border border-white/[.18] bg-[#020617] p-2.5 shadow-[0_34px_80px_rgba(0,0,0,.48),0_0_64px_color-mix(in_srgb,var(--segment-accent)_24%,transparent)] transition-shadow duration-500"
                  role="img"
                  aria-label={`Demonstração animada do fluxo para ${segment.label.toLowerCase()}`}
                  onMouseEnter={() => setPaused(true)}
                  onMouseLeave={() => setPaused(false)}
                  onFocus={() => setPaused(true)}
                  onBlur={() => setPaused(false)}
                >
                  <div className="absolute left-1/2 top-[19px] z-10 h-[22px] w-[82px] -translate-x-1/2 rounded-full bg-[#020617]" />
                  <div className="relative h-full overflow-hidden rounded-[34px] bg-[#071018]">
                    <div
                      className={`${sceneClass(0)} bg-[radial-gradient(circle_at_50%_0%,color-mix(in_srgb,var(--segment-accent)_34%,transparent),transparent_58%),linear-gradient(180deg,#0d1722,#05080f_72%)]`}
                      aria-hidden={scene !== 0}
                    >
                      <div className="mb-4 flex items-center gap-2.5">
                        <div className="grid size-[38px] shrink-0 place-items-center rounded-[13px] bg-[linear-gradient(135deg,var(--segment-accent),var(--segment-accent-2))] text-lg font-black text-slate-900">
                          {segment.brandMark}
                        </div>
                        <div>
                          <strong className="block text-[15px] leading-tight text-white">
                            {segment.brand}
                          </strong>
                          <span className="text-xs text-slate-400">Wi-Fi grátis para clientes</span>
                        </div>
                      </div>
                      <div className="relative min-h-[142px] overflow-hidden rounded-[22px] bg-slate-900 shadow-[0_22px_44px_rgba(0,0,0,.34)]">
                        {segment.image ? (
                          <img
                            src={segment.image}
                            alt={`Banner de exemplo para ${segment.label.toLowerCase()}`}
                            width={720}
                            height={405}
                            loading="lazy"
                            decoding="async"
                            className="block h-[142px] w-full object-contain"
                          />
                        ) : (
                          <div className="relative h-[196px] overflow-hidden bg-[radial-gradient(circle_at_82%_18%,rgba(255,255,255,.34),transparent_25%),linear-gradient(145deg,var(--segment-accent),var(--segment-accent-2))] p-6 text-slate-900">
                            <div className="absolute -bottom-[72px] -right-[54px] size-[190px] rounded-full border-[28px] border-white/20" />
                            <small className="relative z-[1] block text-xs font-black uppercase tracking-[.08em]">
                              {segment.posterEyebrow}
                            </small>
                            <strong className="relative z-[1] mt-3 block max-w-[202px] font-display text-[34px] leading-[.98] tracking-tight">
                              {segment.posterTitle}
                            </strong>
                            <span className="relative z-[1] mt-3.5 block font-extrabold">
                              {segment.posterSubtitle}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="mt-auto pt-5 text-center">
                        <h4 className="text-[21px] font-bold leading-tight text-white">
                          {segment.portalTitle}
                        </h4>
                        <p className="mb-4 mt-2 text-[13px] leading-5 text-slate-400">
                          {segment.portalBody}
                        </p>
                        <div className="flex min-h-[50px] items-center justify-center rounded-[15px] bg-[linear-gradient(135deg,var(--segment-accent),var(--segment-accent-2))] font-black text-slate-900 shadow-[0_16px_34px_color-mix(in_srgb,var(--segment-accent)_28%,transparent)]">
                          Conectar no Wi-Fi
                        </div>
                      </div>
                    </div>

                    <div
                      className={`${sceneClass(1)} bg-[radial-gradient(circle_at_100%_0%,rgba(34,211,238,.16),transparent_46%),linear-gradient(180deg,#0b141f,#05080f_76%)]`}
                      aria-hidden={scene !== 1}
                    >
                      <h4 className="text-2xl font-bold leading-tight tracking-tight text-white">
                        Só falta se identificar
                      </h4>
                      <p className="mb-6 mt-2 text-[13px] leading-5 text-slate-400">
                        Rápido para o cliente e automático para você.
                      </p>
                      {[
                        ["Nome", "Maria Souza"],
                        ["WhatsApp", "(47) 99999-1234"],
                      ].map(([label, value]) => (
                        <div key={label} className="mb-3">
                          <span className="mb-1.5 block text-xs font-extrabold text-slate-300">
                            {label}
                          </span>
                          <div className="flex min-h-[50px] items-center rounded-[14px] border border-white/[.12] bg-white/[.045] px-3.5 text-sm font-semibold text-slate-200">
                            {value}
                            <span className="landing-segment-caret ml-1 h-[18px] w-0.5 bg-cyan-300" />
                          </div>
                        </div>
                      ))}
                      <div className="mb-5 mt-4 flex items-start gap-2.5 text-xs leading-5 text-slate-400">
                        <span className="grid size-5 shrink-0 place-items-center rounded-md bg-cyan-300 text-slate-950">
                          <Check className="size-3.5" strokeWidth={3.5} />
                        </span>
                        Quero receber ofertas e novidades deste negócio. Posso sair quando quiser.
                      </div>
                      <div className="flex min-h-[50px] items-center justify-center rounded-[15px] bg-cyan-400 font-black text-slate-950 shadow-[0_16px_34px_rgba(34,211,238,.22)]">
                        Liberar meu Wi-Fi
                      </div>
                    </div>

                    <div
                      className={`${sceneClass(2)} bg-[radial-gradient(circle_at_100%_0%,rgba(34,211,238,.16),transparent_46%),linear-gradient(180deg,#0b141f,#05080f_76%)]`}
                      aria-hidden={scene !== 2}
                    >
                      <div className="mb-4 flex items-center justify-between">
                        <strong className="text-[15px] text-white">Sua lista de clientes</strong>
                        <span className="rounded-full bg-teal-300/15 px-2 py-1 text-[11px] font-black text-teal-200">
                          atualizando
                        </span>
                      </div>
                      <div className="mb-3.5 rounded-[20px] border border-cyan-400/25 bg-[linear-gradient(145deg,rgba(34,211,238,.16),rgba(255,255,255,.03))] p-5">
                        <span className="text-xs font-extrabold text-slate-400">
                          Contatos captados no mês
                        </span>
                        <strong className="my-1 block font-display text-[44px] leading-none tracking-tight tabular-nums text-white">
                          {formatLandingNumber(displayedResult)}
                        </strong>
                        <small className="font-extrabold text-cyan-300">
                          exemplo calculado ao lado
                        </small>
                      </div>
                      {[
                        ["MS", "Maria Souza", "acabou de conectar · autorizou ofertas", true],
                        ["JP", "João Pedro", "voltou esta semana", false],
                        ["AL", "Ana Lima", "cliente recorrente", false],
                      ].map(([initials, name, detail, isNew]) => (
                        <div
                          key={String(name)}
                          className={`mb-2.5 flex items-center gap-3 rounded-2xl border p-3 ${
                            isNew
                              ? "border-[color-mix(in_srgb,var(--segment-accent)_48%,transparent)] bg-[color-mix(in_srgb,var(--segment-accent)_11%,rgba(255,255,255,.03))]"
                              : "border-white/[.08] bg-white/[.035]"
                          }`}
                        >
                          <div className="grid size-[38px] shrink-0 place-items-center rounded-full bg-slate-800 text-[13px] font-black text-slate-200">
                            {initials}
                          </div>
                          <div>
                            <strong className="block text-[13px] text-white">{name}</strong>
                            <span className="text-[11px] text-slate-400">{detail}</span>
                          </div>
                        </div>
                      ))}
                    </div>

                    <div
                      className={`${sceneClass(3)} bg-[radial-gradient(circle_at_100%_0%,rgba(34,211,238,.16),transparent_46%),linear-gradient(180deg,#0b141f,#05080f_76%)]`}
                      aria-hidden={scene !== 3}
                    >
                      <h4 className="text-2xl font-bold leading-tight tracking-tight text-white">
                        Agora você tem para quem chamar
                      </h4>
                      <p className="mb-5 mt-2 text-[13px] leading-5 text-slate-400">
                        A visita de hoje vira oportunidade de retorno.
                      </p>
                      <div className="mb-4 overflow-hidden rounded-[22px] border border-white/10 bg-[#0d1722]">
                        <div className="min-h-[150px] bg-[radial-gradient(circle_at_88%_12%,rgba(255,255,255,.32),transparent_28%),linear-gradient(145deg,var(--segment-accent),var(--segment-accent-2))] p-5 text-slate-900">
                          <small className="block text-[11px] font-black uppercase tracking-[.08em]">
                            Campanha de retorno
                          </small>
                          <strong className="mt-2.5 block max-w-[190px] font-display text-[32px] leading-none tracking-tight">
                            {segment.returnTitle}
                          </strong>
                        </div>
                        <div className="p-4">
                          <strong className="block text-[15px] text-white">
                            {segment.returnHeading}
                          </strong>
                          <p className="mt-1 text-[13px] leading-5 text-slate-400">
                            {segment.returnBody}
                          </p>
                        </div>
                      </div>
                      <div className="flex min-h-[50px] items-center justify-center rounded-[15px] bg-[linear-gradient(135deg,var(--segment-accent),var(--segment-accent-2))] font-black text-slate-900 shadow-[0_16px_34px_color-mix(in_srgb,var(--segment-accent)_28%,transparent)]">
                        Preparar retorno
                      </div>
                    </div>

                    <div
                      className="absolute inset-x-[18px] bottom-[34px] z-[6] grid grid-cols-4 gap-1"
                      aria-hidden="true"
                    >
                      {SCENE_CAPTIONS.map((caption, index) => (
                        <span
                          key={caption}
                          className="h-1 overflow-hidden rounded-full bg-white/[.18]"
                        >
                          <span
                            key={`${segmentId}-${scene}-${index}`}
                            className={`block h-full rounded-full bg-white ${
                              index < scene
                                ? "w-full"
                                : index === scene && !reducedMotion && !paused && inView
                                  ? "landing-segment-progress"
                                  : index === scene
                                    ? "w-full"
                                    : "w-0"
                            }`}
                          />
                        </span>
                      ))}
                    </div>
                    <p className="absolute inset-x-[18px] bottom-3 z-[6] text-center text-[11px] font-bold text-white/75">
                      {SCENE_CAPTIONS[scene]}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </article>

          <aside className="flex flex-col rounded-[24px] border border-white/[.08] bg-[#0B1118] p-6 shadow-[0_28px_80px_rgba(0,0,0,.28)] sm:p-[34px]">
            <p className="text-[13px] font-extrabold text-cyan-300">Calculadora de contatos</p>
            <h3 className="mt-2.5 font-display text-[34px] font-semibold leading-[1.08] tracking-tight sm:text-[40px]">
              Quantos contatos seu Wi-Fi pode captar?
            </h3>
            <p className="mb-7 mt-3 leading-7 text-slate-400">
              Arraste os números para a realidade do seu negócio. A conta aparece na hora, sem
              esconder a estimativa.
            </p>

            <CalculatorControl
              id="landing-segment-movement"
              label={segment.calculator.movementLabel}
              output={formatLandingNumber(movement)}
              min={segment.calculator.movementMin}
              max={segment.calculator.movementMax}
              step={segment.calculator.movementStep}
              value={movement}
              minLabel={formatLandingNumber(segment.calculator.movementMin)}
              maxLabel={formatLandingNumber(segment.calculator.movementMax)}
              onChange={setMovement}
            />
            <CalculatorControl
              id="landing-segment-frequency"
              label={segment.calculator.frequencyLabel}
              output={`${formatLandingNumber(frequency)} ${segment.calculator.frequencyUnit}`}
              min={segment.calculator.frequencyMin}
              max={segment.calculator.frequencyMax}
              step={1}
              value={frequency}
              minLabel={formatLandingNumber(segment.calculator.frequencyMin)}
              maxLabel={formatLandingNumber(segment.calculator.frequencyMax)}
              onChange={setFrequency}
            />
            <CalculatorControl
              id="landing-segment-adhesion"
              label="Clientes que conectam no Wi-Fi"
              output={`${adhesion}%`}
              min={10}
              max={50}
              step={1}
              value={adhesion}
              minLabel="10% conservador"
              maxLabel="50% movimento forte"
              onChange={setAdhesion}
            />

            <div
              className="mt-auto rounded-[22px] border border-cyan-400/30 bg-[radial-gradient(circle_at_100%_0%,rgba(34,211,238,.2),transparent_48%),linear-gradient(145deg,rgba(34,211,238,.11),rgba(255,255,255,.025))] p-6"
              aria-live="polite"
            >
              <span className="text-[13px] font-black text-cyan-200">
                Contatos captados por mês
              </span>
              <div className="mb-1 mt-1.5 flex flex-wrap items-baseline gap-x-2.5">
                <strong className="font-display text-[64px] leading-[.95] tracking-tight tabular-nums text-white sm:text-[76px]">
                  {formatLandingNumber(displayedResult)}
                </strong>
                <span className="font-extrabold text-slate-400">contatos/mês</span>
              </div>
              <p className="mb-3.5 text-sm leading-6 text-slate-300">
                {formatLandingNumber(movement)} {segment.calculator.formulaMovementUnit} ×{" "}
                {formatLandingNumber(frequency)} {segment.calculator.formulaFrequencyUnit} ×{" "}
                {adhesion}% conectando
              </p>
              <div className="flex items-center justify-between gap-4 border-y border-white/10 py-3 text-sm text-slate-400">
                <span>Em 3 meses, no mesmo ritmo</span>
                <strong className="tabular-nums text-white">
                  {formatLandingNumber(result * 3)} contatos
                </strong>
              </div>
              <p className="mb-4 mt-3 text-[12.5px] leading-5 text-slate-500">
                Estimativa ilustrativa. O resultado real depende do movimento, da oferta e de
                quantos clientes conectam. Parte dos contatos pode ser de clientes repetidos.
              </p>
              <button
                type="button"
                onClick={() =>
                  openPreSaleChat({ summary: buildLandingPreSaleSummary(segment, result) })
                }
                className="flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-cyan-400 text-base font-black text-slate-950 shadow-[0_18px_38px_rgba(34,211,238,.2)] transition hover:-translate-y-px hover:bg-cyan-300 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-200"
              >
                Quero captar os meus <ArrowRight className="size-5" aria-hidden="true" />
              </button>
              <p className="mt-3 text-center text-[12.5px] text-slate-500">
                14 dias grátis · sem cartão · cancele quando quiser
              </p>
            </div>
          </aside>
        </div>

        <p className="mt-8 text-center text-base font-semibold leading-7 text-slate-200">
          E para qualquer empresa que disponibilize Wi-Fi aos seus clientes.
        </p>
      </div>
    </section>
  );
}
