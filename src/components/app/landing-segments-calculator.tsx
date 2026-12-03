import { ArrowRight, Beer, Croissant, RotateCcw, Store, Ticket } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { openPreSaleChat } from "@/components/app/pre-sale-form";
import {
  LANDING_ADHESION_SCENARIOS,
  LANDING_SEGMENTS,
  LANDING_SEGMENT_ORDER,
  buildLandingPreSaleSummary,
  calculateLandingContacts,
  calculateLandingScenarios,
  formatLandingNumber,
  type LandingSegmentId,
} from "@/lib/landing-segments";

const SEGMENT_ICONS = {
  bar: Beer,
  padaria: Croissant,
  loja: Store,
  eventos: Ticket,
} satisfies Record<LandingSegmentId, typeof Beer>;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function rangeBackground(value: number, min: number, max: number) {
  const percent = ((value - min) / (max - min)) * 100;
  return `linear-gradient(90deg, #22d3ee ${percent}%, rgba(255,255,255,.12) ${percent}%)`;
}

function CalculatorControl({
  id,
  label,
  helper,
  min,
  max,
  step,
  value,
  unit,
  minLabel,
  maxLabel,
  onChange,
}: {
  id: string;
  label: string;
  helper: string;
  min: number;
  max: number;
  step: number;
  value: number;
  unit?: string;
  minLabel: string;
  maxLabel: string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  function commitDraft() {
    const parsed = Number(draft.replace(/\D/g, ""));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDraft(String(value));
      return;
    }
    onChange(clamp(Math.round(parsed), min, max));
  }

  return (
    <div>
      <div className="flex items-start justify-between gap-4">
        <div>
          <label htmlFor={id} className="text-[15px] font-bold text-white">
            {label}
          </label>
          <p className="mt-1 text-[13px] leading-5 text-slate-500">{helper}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-cyan-400/25 bg-cyan-400/10 py-1 pl-3 pr-2.5 focus-within:border-cyan-300/60">
          <input
            aria-label={`${label} (digitar valor)`}
            inputMode="numeric"
            pattern="[0-9]*"
            value={draft}
            onChange={(event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, 5))}
            onBlur={commitDraft}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            className="w-12 bg-transparent text-right font-extrabold tabular-nums text-cyan-100 outline-none"
          />
          {unit ? <span className="text-xs font-bold text-cyan-200/70">{unit}</span> : null}
        </div>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="landing-calculator-range mt-4 h-2 w-full cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 focus-visible:ring-offset-4 focus-visible:ring-offset-[#0B1118]"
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
  const [reducedMotion, setReducedMotion] = useState(false);

  const result = useMemo(
    () => calculateLandingContacts(movement, frequency, adhesion),
    [movement, frequency, adhesion],
  );
  const scenarios = useMemo(
    () => calculateLandingScenarios(movement, frequency),
    [movement, frequency],
  );
  const strongestScenario = scenarios[scenarios.length - 1]?.contacts ?? 1;
  const [displayedResult, setDisplayedResult] = useState(result);
  const displayedResultRef = useRef(result);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(preference.matches);
    update();
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);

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
  }

  function resetExample() {
    setMovement(segment.calculator.movement);
    setFrequency(segment.calculator.frequency);
    setAdhesion(25);
  }

  const sectionStyle = {
    "--segment-accent": segment.accent,
    "--segment-accent-2": segment.accent2,
  } as CSSProperties;

  return (
    <section
      id="calculadora"
      className="relative scroll-mt-20 overflow-hidden border-y border-white/[.07] bg-[#070D13]"
      style={sectionStyle}
      aria-labelledby="calculadora-title"
    >
      <style>{`
        .landing-calculator-range::-webkit-slider-thumb {
          width: 26px; height: 26px; appearance: none; border: 4px solid #082f3a;
          border-radius: 999px; background: #fff;
          box-shadow: 0 8px 22px rgba(0,0,0,.36), 0 0 0 5px rgba(34,211,238,.16);
        }
        .landing-calculator-range::-moz-range-thumb {
          width: 18px; height: 18px; border: 4px solid #082f3a; border-radius: 999px;
          background: #fff; box-shadow: 0 8px 22px rgba(0,0,0,.36), 0 0 0 5px rgba(34,211,238,.16);
        }
      `}</style>
      <div
        className="pointer-events-none absolute inset-0"
        aria-hidden="true"
        style={{
          background:
            "radial-gradient(circle at 12% 0%, color-mix(in srgb, var(--segment-accent) 14%, transparent), transparent 34rem), radial-gradient(circle at 92% 8%, rgba(34,211,238,.14), transparent 30rem)",
        }}
      />
      <div className="relative mx-auto max-w-7xl px-5 py-16 sm:px-8 sm:py-20">
        <div className="max-w-3xl">
          <h2
            id="calculadora-title"
            className="font-display text-4xl font-semibold tracking-tight sm:text-5xl"
          >
            Quantos contatos seu Wi-Fi pode captar?
          </h2>
          <p className="mt-4 max-w-2xl leading-7 text-slate-400">
            Coloque o movimento real do seu negócio. A calculadora mostra a conta aberta, sem
            esconder a estimativa.
          </p>
        </div>

        <div className="mt-9 overflow-hidden rounded-[28px] border border-white/[.09] bg-[#0B1118] shadow-[0_32px_90px_rgba(0,0,0,.34)]">
          <div className="grid lg:grid-cols-[minmax(0,1.04fr)_minmax(380px,.96fr)]">
            <div className="p-6 sm:p-9">
              <div
                className="grid grid-cols-2 gap-2 rounded-[20px] border border-white/[.08] bg-[#05080F]/80 p-2 sm:grid-cols-4"
                role="group"
                aria-label="Escolher tipo de negócio"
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
                      className={`flex min-h-12 items-center justify-center gap-2 rounded-[14px] border px-3 font-extrabold transition focus-visible:outline-2 focus-visible:outline-cyan-300 ${
                        selected
                          ? "border-[color-mix(in_srgb,var(--segment-accent)_55%,transparent)] bg-[color-mix(in_srgb,var(--segment-accent)_16%,#0B1118)] text-white"
                          : "border-transparent text-slate-400 hover:bg-white/[.045] hover:text-white"
                      }`}
                    >
                      <Icon className="size-5 shrink-0" aria-hidden="true" />
                      {item.label}
                    </button>
                  );
                })}
              </div>

              <div className="mt-9 grid gap-8">
                <CalculatorControl
                  id="landing-calculator-movement"
                  label={segment.calculator.movementLabel}
                  helper={
                    segmentId === "eventos"
                      ? "Quantas pessoas participam de cada evento, em média."
                      : "Quantas pessoas passam pelo seu negócio em um dia comum."
                  }
                  min={segment.calculator.movementMin}
                  max={segment.calculator.movementMax}
                  step={segment.calculator.movementStep}
                  value={movement}
                  minLabel={formatLandingNumber(segment.calculator.movementMin)}
                  maxLabel={formatLandingNumber(segment.calculator.movementMax)}
                  onChange={setMovement}
                />
                <CalculatorControl
                  id="landing-calculator-frequency"
                  label={segment.calculator.frequencyLabel}
                  helper={
                    segmentId === "eventos"
                      ? "Quantas edições acontecem em um mês comum."
                      : "Quantos dias por mês o seu negócio recebe clientes."
                  }
                  min={segment.calculator.frequencyMin}
                  max={segment.calculator.frequencyMax}
                  step={1}
                  value={frequency}
                  unit={segment.calculator.frequencyUnit}
                  minLabel={formatLandingNumber(segment.calculator.frequencyMin)}
                  maxLabel={formatLandingNumber(segment.calculator.frequencyMax)}
                  onChange={setFrequency}
                />

                <div>
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <label
                        htmlFor="landing-calculator-adhesion"
                        className="text-[15px] font-bold text-white"
                      >
                        Clientes que conectam no Wi-Fi
                      </label>
                      <p className="mt-1 text-[13px] leading-5 text-slate-500">
                        Comece pelo cenário provável e ajuste para a sua realidade.
                      </p>
                    </div>
                    <output
                      htmlFor="landing-calculator-adhesion"
                      className="min-w-[76px] rounded-full border border-cyan-400/25 bg-cyan-400/10 px-3 py-1.5 text-center font-extrabold tabular-nums text-cyan-100"
                    >
                      {adhesion}%
                    </output>
                  </div>
                  <div
                    className="mt-4 grid grid-cols-3 gap-2"
                    role="group"
                    aria-label="Cenário de adesão"
                  >
                    {LANDING_ADHESION_SCENARIOS.map((scenario) => (
                      <button
                        key={scenario.id}
                        type="button"
                        aria-pressed={adhesion === scenario.adhesion}
                        onClick={() => setAdhesion(scenario.adhesion)}
                        className={`min-h-11 rounded-xl border px-2 text-sm font-extrabold transition focus-visible:outline-2 focus-visible:outline-cyan-300 ${
                          adhesion === scenario.adhesion
                            ? "border-cyan-300/50 bg-cyan-400/15 text-white"
                            : "border-white/[.09] bg-white/[.025] text-slate-400 hover:border-white/20 hover:text-white"
                        }`}
                      >
                        {scenario.label} · {scenario.adhesion}%
                      </button>
                    ))}
                  </div>
                  <input
                    id="landing-calculator-adhesion"
                    type="range"
                    min={10}
                    max={50}
                    step={1}
                    value={adhesion}
                    onChange={(event) => setAdhesion(Number(event.target.value))}
                    className="landing-calculator-range mt-5 h-2 w-full cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-cyan-300 focus-visible:ring-offset-4 focus-visible:ring-offset-[#0B1118]"
                    style={{ background: rangeBackground(adhesion, 10, 50) }}
                  />
                  <div className="mt-2 flex justify-between text-xs text-slate-500">
                    <span>10% conservador</span>
                    <span>50% movimento forte</span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={resetExample}
                className="mt-8 inline-flex items-center gap-2 text-sm font-bold text-slate-400 transition hover:text-white focus-visible:outline-2 focus-visible:outline-cyan-300"
              >
                <RotateCcw className="size-4" aria-hidden="true" />
                Voltar aos números de exemplo
              </button>
            </div>

            <aside className="relative overflow-hidden border-t border-white/[.08] bg-[radial-gradient(circle_at_100%_0%,rgba(34,211,238,.2),transparent_48%),linear-gradient(145deg,rgba(34,211,238,.1),rgba(255,255,255,.025))] p-6 sm:p-9 lg:border-l lg:border-t-0">
              <div aria-live="polite">
                <p className="text-[13px] font-black text-cyan-200">Você pode captar cerca de</p>
                <div className="mt-2 flex flex-wrap items-baseline gap-x-3">
                  <strong className="font-display text-[76px] leading-[.92] tracking-tight tabular-nums text-white sm:text-[92px]">
                    {formatLandingNumber(displayedResult)}
                  </strong>
                  <span className="text-lg font-extrabold text-slate-300">contatos/mês</span>
                </div>
                <p className="mt-4 rounded-2xl border border-white/10 bg-[#05080F]/45 px-4 py-3 text-sm leading-6 text-slate-300">
                  {formatLandingNumber(movement)} {segment.calculator.formulaMovementUnit} ×{" "}
                  {formatLandingNumber(frequency)} {segment.calculator.formulaFrequencyUnit} ×{" "}
                  {adhesion}% conectando
                </p>
              </div>

              <div className="mt-5 grid grid-cols-3 gap-2">
                {[
                  [
                    formatLandingNumber(frequency > 0 ? result / frequency : 0),
                    segment.calculator.dailyMetricLabel,
                  ],
                  [formatLandingNumber(result * 3), "em 3 meses"],
                  [formatLandingNumber(result * 12), "em 12 meses"],
                ].map(([value, label]) => (
                  <div
                    key={label}
                    className="rounded-2xl border border-white/[.08] bg-white/[.03] px-3 py-4 text-center"
                  >
                    <strong className="block text-lg tabular-nums text-white sm:text-xl">
                      {value}
                    </strong>
                    <span className="mt-1 block text-[11px] font-semibold leading-4 text-slate-500">
                      {label}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-7">
                <p className="text-sm font-extrabold text-white">Compare os cenários</p>
                <div className="mt-3 grid gap-2">
                  {scenarios.map((scenario) => {
                    const selected = adhesion === scenario.adhesion;
                    return (
                      <button
                        key={scenario.id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setAdhesion(scenario.adhesion)}
                        className={`rounded-2xl border px-4 py-3 text-left transition focus-visible:outline-2 focus-visible:outline-cyan-300 ${
                          selected
                            ? "border-cyan-300/45 bg-cyan-400/10"
                            : "border-white/[.08] bg-white/[.025] hover:border-white/20"
                        }`}
                      >
                        <span className="flex items-center justify-between gap-4">
                          <span className="text-sm font-bold text-slate-300">
                            {scenario.label} · {scenario.adhesion}%
                          </span>
                          <strong className="tabular-nums text-white">
                            {formatLandingNumber(scenario.contacts)}/mês
                          </strong>
                        </span>
                        <span className="mt-2.5 block h-1.5 overflow-hidden rounded-full bg-white/10">
                          <span
                            className="block h-full rounded-full bg-[linear-gradient(90deg,var(--segment-accent),#22d3ee)] transition-[width] duration-500"
                            style={{
                              width: `${Math.max(4, (scenario.contacts / strongestScenario) * 100)}%`,
                            }}
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={() =>
                  openPreSaleChat({
                    summary: buildLandingPreSaleSummary(segment, {
                      movement,
                      frequency,
                      adhesion,
                      estimatedContacts: result,
                    }),
                  })
                }
                className="mt-7 flex min-h-[56px] w-full items-center justify-center gap-2 rounded-2xl bg-cyan-400 text-base font-black text-slate-950 shadow-[0_18px_38px_rgba(34,211,238,.2)] transition hover:-translate-y-px hover:bg-cyan-300 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-cyan-200"
              >
                Quero captar os meus <ArrowRight className="size-5" aria-hidden="true" />
              </button>
              <p className="mt-3 text-center text-[12.5px] text-slate-400">
                14 dias grátis · sem cartão · cancele quando quiser
              </p>
              <p className="mt-4 text-[12.5px] leading-5 text-slate-500">
                Estimativa ilustrativa. O resultado real depende do movimento, da oferta e de
                quantos clientes conectam. Parte dos contatos pode ser de clientes repetidos.
              </p>
            </aside>
          </div>
        </div>
      </div>
    </section>
  );
}
