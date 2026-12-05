/**
 * O documento dentro do iframe já está pronto para mostrar?
 *
 * "interactive" = o HTML foi lido (o formulário do portal já está visível);
 * "complete" = tudo carregado. "loading" (ou sem documento) = ainda não.
 *
 * O acesso a contentDocument pode falhar (iframe de outra origem) — nesse
 * caso responde "não pronto" e quem chama usa outro caminho (onLoad / teto).
 */
export function isFrameDocumentReady(
  frame: { contentDocument?: { readyState?: string } | null } | null | undefined,
): boolean {
  try {
    const state = frame?.contentDocument?.readyState;
    return state === "interactive" || state === "complete";
  } catch {
    return false;
  }
}

/**
 * O iframe trocou de demonstração (o loop reiniciou e o `src` mudou)?
 *
 * Na primeira montagem não há `src` anterior (null) — não é reinício, e o
 * overlay "Carregando portal…" já nasce visível (`loaded` começa false).
 * Só quando o `src` MUDA o overlay precisa voltar a aparecer: sem o reset,
 * o `loaded` continua true do ciclo anterior e o celular/notebook fica num
 * retângulo preto (#05080F) enquanto o novo documento carrega — o "espaço
 * em preto" que aparecia depois das caixas de seleção, quando o ciclo
 * terminava e o loop recarregava o iframe.
 */
export function shouldResetFrameLoaded(
  prevSrc: string | null,
  nextSrc: string,
): boolean {
  return prevSrc !== null && prevSrc !== nextSrc;
}
