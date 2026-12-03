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
}

export interface LandingSegment {
  id: LandingSegmentId;
  label: string;
  tabHint: string;
  headline: string;
  kicker: string;
  title: string;
  body: string;
  steps: Array<{ title: string; body: string }>;
  exampleNote: string;
  brand: string;
  brandMark: string;
  image?: string;
  posterEyebrow?: string;
  posterTitle?: string;
  posterSubtitle?: string;
  portalTitle: string;
  portalBody: string;
  returnTitle: string;
  returnHeading: string;
  returnBody: string;
  accent: string;
  accent2: string;
  calculator: LandingSegmentCalculator;
}

export const LANDING_SEGMENT_ORDER: LandingSegmentId[] = ["bar", "padaria", "loja", "eventos"];

export const LANDING_SEGMENTS: Record<LandingSegmentId, LandingSegment> = {
  bar: {
    id: "bar",
    label: "Bares",
    tabHint: "happy hour e retorno",
    headline: "no seu bar",
    kicker: "Bar e restaurante",
    title: "Sexta cheia vira base para o sábado",
    body: "O cliente conecta para usar o Wi-Fi, vê a oferta do bar e deixa o contato. Depois, você não depende só de ele lembrar de voltar.",
    steps: [
      {
        title: "Conecta no portal do bar",
        body: "A primeira tela já mostra a marca e a oferta do dia.",
      },
      {
        title: "Deixa o contato com autorização",
        body: "Nome e WhatsApp entram na sua lista, sem anotação manual.",
      },
      {
        title: "Você chama para o próximo happy hour",
        body: "A base fica pronta para campanhas e ações de retorno.",
      },
    ],
    exampleNote: "Exemplo com o Boteco do Barão, em loop curto das telas do produto.",
    brand: "Boteco do Barão",
    brandMark: "B",
    image: "/marketing/segmentos/bar.svg",
    portalTitle: "Conecte e aproveite",
    portalBody: "Entre no Wi-Fi e veja as ofertas de hoje.",
    returnTitle: "Happy hour de sábado",
    returnHeading: "Quem veio na sexta recebe o convite",
    returnBody: "Use sua base para divulgar a próxima oferta sem depender só do movimento da rua.",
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
    },
  },
  padaria: {
    id: "padaria",
    label: "Padarias",
    tabHint: "café, almoço e volta",
    headline: "na sua padaria",
    kicker: "Padaria e confeitaria",
    title: "Café da manhã vira cliente do almoço",
    body: "Quem passa cedo conecta, vê a oferta do dia e entra na sua lista. Depois você chama para o almoço, para a cuca do fim de semana e para a próxima visita.",
    steps: [
      {
        title: "Conecta no portal da padaria",
        body: "A oferta aparece antes mesmo de liberar a internet.",
      },
      {
        title: "Deixa o contato com autorização",
        body: "Nome e WhatsApp entram na sua lista, sem anotação manual.",
      },
      {
        title: "Você chama para a próxima refeição",
        body: "A base ajuda a transformar passagem rápida em retorno.",
      },
    ],
    exampleNote: "Exemplo com a Efraim Confeitaria e Padaria, em loop curto das telas do produto.",
    brand: "Efraim Padaria",
    brandMark: "E",
    image: "/marketing/segmentos/padaria.svg",
    portalTitle: "Wi-Fi com cheiro de café",
    portalBody: "Conecte e veja o combo de hoje.",
    returnTitle: "Almoço de amanhã",
    returnHeading: "Quem tomou café recebe o convite",
    returnBody: "Use a base para divulgar pratos, encomendas e ofertas da semana.",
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
    },
  },
  loja: {
    id: "loja",
    label: "Lojas",
    tabHint: "vitrine e novidades",
    headline: "na sua loja",
    kicker: "Loja e varejo",
    title: "Quem entra na loja entra na sua base",
    body: "O cliente conecta, vê a novidade da vitrine e deixa o contato. Quando chega coleção nova ou promoção, você já sabe para quem avisar.",
    steps: [
      {
        title: "Conecta no portal da loja",
        body: "A primeira tela mostra a campanha e a identidade da loja.",
      },
      {
        title: "Deixa o contato com autorização",
        body: "Nome e WhatsApp entram na sua lista, sem anotação manual.",
      },
      {
        title: "Você avisa da próxima novidade",
        body: "A base fica pronta para lançamentos, reposições e promoções.",
      },
    ],
    exampleNote: "Exemplo visual fictício de loja, em loop curto das telas do produto.",
    brand: "Loja Exemplo",
    brandMark: "L",
    posterEyebrow: "Nova coleção",
    posterTitle: "Chegou na vitrine",
    posterSubtitle: "Conecte e veja primeiro",
    portalTitle: "Veja antes de todo mundo",
    portalBody: "Entre no Wi-Fi e confira as novidades da loja.",
    returnTitle: "Novidades da semana",
    returnHeading: "Quem visitou recebe o aviso",
    returnBody: "Use sua base para divulgar chegada de produtos e campanhas da loja.",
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
    },
  },
  eventos: {
    id: "eventos",
    label: "Eventos",
    tabHint: "base pós-evento",
    headline: "no seu evento",
    kicker: "Eventos e feiras",
    title: "Muita gente conectada em um só dia",
    body: "O participante conecta, vê a programação e deixa o contato. Quando o evento termina, a base continua com você para a próxima edição.",
    steps: [
      {
        title: "Conecta no portal do evento",
        body: "Programação, patrocinadores e avisos aparecem na tela de conexão.",
      },
      {
        title: "Deixa o contato com autorização",
        body: "Nome e WhatsApp entram na sua lista, sem anotação manual.",
      },
      {
        title: "Você chama para a próxima edição",
        body: "A base do evento não se perde quando as luzes apagam.",
      },
    ],
    exampleNote: "Exemplo visual fictício de evento, em loop curto das telas do produto.",
    brand: "Festival Exemplo",
    brandMark: "F",
    posterEyebrow: "Hoje no evento",
    posterTitle: "Programação completa",
    posterSubtitle: "Conecte e não perca nada",
    portalTitle: "Não perca nenhuma atração",
    portalBody: "Entre no Wi-Fi e veja horários e avisos do evento.",
    returnTitle: "Próxima edição",
    returnHeading: "Quem participou recebe o convite",
    returnBody: "Use a base para vender a próxima edição e divulgar parceiros.",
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
    },
  },
};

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

export function formatLandingNumber(value: number): string {
  return Math.round(value).toLocaleString("pt-BR");
}

export function buildLandingPreSaleSummary(
  segment: LandingSegment,
  estimatedContacts: number,
): string {
  return `Vim da calculadora do site. Meu segmento é ${segment.kicker.toLowerCase()} e a estimativa foi de ${formatLandingNumber(estimatedContacts)} contatos captados por mês.`;
}
