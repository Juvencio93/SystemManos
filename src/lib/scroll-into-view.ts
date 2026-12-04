/**
 * Rolagem mínima ("nearest") para um elemento dentro do documento do portal.
 *
 * Por que NÃO centralizar: o botão Conectar é o ÚLTIMO elemento do
 * formulário — centralizá-lo rola o documento até o fim e o botão para no
 * meio da tela, com o fundo preto do portal ocupando todo o vão abaixo dele
 * (só o rodapé pequeno existe abaixo do botão). No celular (390×844) a
 * demonstração rolava de 488 até a rolagem máxima (763) e o botão parava em
 * 619–675px, ~160px acima da posição padrão (fixo embaixo, ~780–836px).
 *
 * "Nearest" rola só o necessário para o elemento ficar totalmente visível:
 * descendo, a base dele para `margin` px acima da base da tela; subindo, o
 * topo dele para `margin` px abaixo do topo. Se já estiver visível, não
 * rola nada. Devolve o scrollY alvo, ou null quando não precisa rolar.
 *
 * `bottomReserve` reserva espaço na base da tela para uma barra fixa — no
 * celular o botão Conectar é `max-sm:sticky bottom-2` e ocupa a base da
 * tela (56px de altura + 8px de `bottom-2` + 8px de folga = 72px). Sem a
 * reserva, um campo rolado para a base da tela ficaria escondido ATRÁS do
 * botão fixo. A reserva NUNCA se aplica ao próprio botão (ele É a barra).
 */
export function nearestScrollTarget(args: {
  /** Topo do elemento em coordenadas da viewport (getBoundingClientRect). */
  elementTop: number;
  /** Base do elemento em coordenadas da viewport (getBoundingClientRect). */
  elementBottom: number;
  /** Rolagem atual do documento. */
  scrollY: number;
  /** Altura da viewport. */
  viewportHeight: number;
  /** Folga em px nas bordas da tela (padrão 16). */
  margin?: number;
  /** Espaço reservado na base da tela para uma barra fixa (padrão 0). */
  bottomReserve?: number;
}): number | null {
  const margin = args.margin ?? 16;
  const bottomReserve = args.bottomReserve ?? 0;
  const visibleBottom = args.viewportHeight - margin - bottomReserve;
  if (args.elementBottom > visibleBottom) {
    return args.scrollY + args.elementBottom - visibleBottom;
  }
  if (args.elementTop < margin) {
    return args.scrollY + args.elementTop - margin;
  }
  return null;
}
