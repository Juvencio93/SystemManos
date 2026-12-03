export type LandingSegmentId = "bar" | "padaria" | "loja" | "eventos";

export interface LandingSegmentCalculator {
  movementLabel: string;
  movement: number;
  movementMin: number;
  movementMax: number;
  movementStep: number;
  frequencyLabel: string;
  frequency: number;
  frequencyMin: number;
  frequencyMax: number;
  frequencyUnit: string;
  formulaMovementUnit: string;
  formulaFrequencyUnit: string;
  dailyMetricLabel: string;
}

export interface LandingSegment {
  id: LandingSegmentId;
  label: string;
  summarySegment: string;
  accent: string;
  accent2: string;
  calculator: LandingSegmentCalculator;
}

export const LANDING_SEGMENT_ORDER: LandingSegmentId[] = ["bar", "padaria", "loja", "eventos"];

export const LANDING_SEGMENTS: Record<LandingSegmentId, LandingSegment> = {
  bar: {
    id: "bar",
    label: "Bares",
    summarySegment: "bar e restaurante",
    accent: "#f59e0b",
    accent2: "#f97316",
    calculator: {
      movementLabel: "Clientes por dia",
      movement: 80,
      movementMin: 10,
      movementMax: 300,
      movementStep: 5,
      frequencyLabel: "Dias de movimento no mês",
      frequency: 26,
      frequencyMin: 1,
      frequencyMax: 31,
      frequencyUnit: "dias",
      formulaMovementUnit: "clientes/dia",
      formulaFrequencyUnit: "dias",
      dailyMetricLabel: "por dia de movimento",
    },
  },
  padaria: {
    id: "padaria",
    label: "Padarias",
    summarySegment: "padaria e confeitaria",
    accent: "#fbbf24",
    accent2: "#d97706",
    calculator: {
      movementLabel: "Clientes por dia",
      movement: 140,
      movementMin: 10,
      movementMax: 400,
      movementStep: 5,
      frequencyLabel: "Dias de movimento no mês",
      frequency: 30,
      frequencyMin: 1,
      frequencyMax: 31,
      frequencyUnit: "dias",
      formulaMovementUnit: "clientes/dia",
      formulaFrequencyUnit: "dias",
      dailyMetricLabel: "por dia de movimento",
    },
  },
  loja: {
    id: "loja",
    label: "Lojas",
    summarySegment: "loja e varejo",
    accent: "#a78bfa",
    accent2: "#ec4899",
    calculator: {
      movementLabel: "Clientes por dia",
      movement: 60,
      movementMin: 10,
      movementMax: 300,
      movementStep: 5,
      frequencyLabel: "Dias de movimento no mês",
      frequency: 26,
      frequencyMin: 1,
      frequencyMax: 31,
      frequencyUnit: "dias",
      formulaMovementUnit: "clientes/dia",
      formulaFrequencyUnit: "dias",
      dailyMetricLabel: "por dia de movimento",
    },
  },
  eventos: {
    id: "eventos",
    label: "Eventos",
    summarySegment: "eventos e feiras",
    accent: "#2dd4bf",
    accent2: "#fb7185",
    calculator: {
      movementLabel: "Participantes por evento",
      movement: 300,
      movementMin: 50,
      movementMax: 2000,
      movementStep: 50,
      frequencyLabel: "Eventos por mês",
      frequency: 4,
      frequencyMin: 1,
      frequencyMax: 30,
      frequencyUnit: "eventos",
      formulaMovementUnit: "participantes/evento",
      formulaFrequencyUnit: "eventos",
      dailyMetricLabel: "por evento",
    },
  },
};

export const LANDING_ADHESION_SCENARIOS = [
  { id: "conservador", label: "Conservador", adhesion: 15 },
  { id: "provavel", label: "Provável", adhesion: 25 },
  { id: "forte", label: "Forte", adhesion: 40 },
] as const;

export function calculateLandingContacts(
  movement: number,
  frequency: number,
  adhesionPercent: number,
): number {
  const safeMovement = Math.max(0, movement);
  const safeFrequency = Math.max(0, frequency);
  const safeAdhesion = Math.min(100, Math.max(0, adhesionPercent));
  return Math.round(safeMovement * safeFrequency * (safeAdhesion / 100));
}

export function calculateLandingScenarios(movement: number, frequency: number) {
  return LANDING_ADHESION_SCENARIOS.map((scenario) => ({
    ...scenario,
    contacts: calculateLandingContacts(movement, frequency, scenario.adhesion),
  }));
}

export function formatLandingNumber(value: number): string {
  return Math.round(value).toLocaleString("pt-BR");
}

export function buildLandingPreSaleSummary(
  segment: LandingSegment,
  details: {
    movement: number;
    frequency: number;
    adhesion: number;
    estimatedContacts: number;
  },
): string {
  return `Vim da calculadora do site. Meu segmento é ${segment.summarySegment}: ${formatLandingNumber(details.movement)} ${segment.calculator.formulaMovementUnit}, ${formatLandingNumber(details.frequency)} ${segment.calculator.formulaFrequencyUnit} por mês e ${details.adhesion}% conectando no Wi-Fi. A estimativa foi de ${formatLandingNumber(details.estimatedContacts)} contatos captados por mês.`;
}
