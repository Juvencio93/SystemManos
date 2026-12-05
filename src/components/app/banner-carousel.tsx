import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { defaultPortalAppearance, type PortalAppearance } from "@/lib/campaign-appearance";
import { portalTheme } from "@/lib/portal-theme";
import { isVideoPath, videoPosterUrl } from "@/components/app/campaigns/campaign-editor-model";

const intervalMs = 5500;

export function BannerCarousel({
  urls,
  alt,
  appearance = defaultPortalAppearance,
  // Demonstração (mockups da landing, autoplay=1): o slide de vídeo mostra
  // só a foto de capa — o .mp4 (4MB no Boteco) NÃO é baixado aqui. O
  // download pesado atrasava o primeiro quadro e deixava o banner como um
  // retângulo cinza pulsante até a demonstração rolar o vídeo para fora da
  // tela: parecia vídeo quebrado. No portal real o vídeo toca normalmente,
  // com a foto de capa por baixo até o primeiro quadro chegar (ver abaixo).
  demoMode = false,
}: {
  urls: string[];
  alt: string;
  appearance?: PortalAppearance;
  demoMode?: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [progressKey, setProgressKey] = useState(0);
  const [loadedUrls, setLoadedUrls] = useState<Set<string>>(() => new Set());
  const touchStart = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const select = useCallback(
    (next: number) => {
      setIndex((next + urls.length) % urls.length);
      setProgressKey((current) => current + 1);
    },
    [urls.length],
  );

  const currentUrl = urls[index] ?? "";
  // O slide de vídeo é vídeo SÓ no portal real. Na demonstração ele é a
  // foto de capa (demoMode): o carrossel avança por timer como um slide de
  // imagem — sem <video>, sem .mp4. No portal real o carrossel não avança
  // por timer no slide de vídeo — avança no onEnded.
  const currentIsVideo = isVideoPath(currentUrl) && !demoMode;

  // Pausa o video ao sair dele e retoma (do inicio, se ja terminou) ao voltar.
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    if (currentIsVideo) {
      if (el.ended) el.currentTime = 0;
      // Dentro do mockup da pagina inicial o portal roda num iframe: a
      // play() pode ser recusada enquanto o documento nao estiver ativo.
      // Tentamos de novo quando o elemento sinaliza que ja pode tocar.
      const attempt = () => el.play().catch(() => {});
      attempt();
      el.addEventListener("canplay", attempt);
      // O carrossel não avança por timer em slide de vídeo — só no onEnded.
      // Se o vídeo nunca começa a tocar (play() recusada ou .mp4 que não
      // carrega nesse navegador), o banner congela para sempre no poster.
      // Timeout de segurança: após ~4s, se o vídeo continuar pausado,
      // avança para o próximo slide. O timeout é limpo quando o vídeo
      // começa a tocar ("playing") ou quando o efeito é desmontado.
      const stuckTimer = window.setTimeout(() => {
        if (el.paused && !el.ended) select(index + 1);
      }, 4000);
      // Teto absoluto: mesmo que o vídeo toque, o slide não passa de ~15s
      // sem o onEnded — o banner nunca fica travado num slide só.
      const maxTimer = window.setTimeout(() => select(index + 1), 15000);
      const clearStuckTimer = () => window.clearTimeout(stuckTimer);
      el.addEventListener("playing", clearStuckTimer);
      return () => {
        el.removeEventListener("canplay", attempt);
        el.removeEventListener("playing", clearStuckTimer);
        window.clearTimeout(stuckTimer);
        window.clearTimeout(maxTimer);
      };
    }
    el.pause();
    return undefined;
  }, [currentIsVideo, index, select]);

  useEffect(() => {
    if (!appearance.autoplayEnabled || urls.length < 2 || currentIsVideo) return;
    const timer = window.setInterval(() => select(index + 1), intervalMs);
    return () => window.clearInterval(timer);
  }, [appearance.autoplayEnabled, currentIsVideo, index, select, urls.length]);

  useEffect(() => {
    if (index >= urls.length) setIndex(0);
  }, [index, urls.length]);

  useEffect(() => {
    if (urls.length < 2) return;
    const nextUrl = urls[(index + 1) % urls.length] ?? "";
    // Em demonstração, pré-carrega a foto de capa do próximo vídeo (é o
    // próprio conteúdo do slide lá). No portal real o vídeo não é
    // pré-carregado (só imagem).
    if (isVideoPath(nextUrl) && !demoMode) return;
    const preloadUrl = isVideoPath(nextUrl) ? videoPosterUrl(nextUrl) : nextUrl;
    const nextImage = new Image();
    nextImage.decoding = "async";
    nextImage.src = preloadUrl;
  }, [index, urls, demoMode]);

  if (urls.length === 0) return null;

  const hasNavigation = urls.length > 1;
  const theme = portalTheme(appearance);
  const progressStyle = {
    animationDuration: `${intervalMs}ms`,
    backgroundColor: theme.palette.indicator,
  };

  return (
    <section className="space-y-3" aria-label="Banners da campanha">
      <div
        className={`group relative overflow-hidden bg-[color:var(--portal-surface-alt)] ${theme.bannerClass}`}
        style={theme.bannerStyle}
        onTouchStart={(event) => {
          touchStart.current = event.touches[0]?.clientX ?? null;
        }}
        onTouchEnd={(event) => {
          const start = touchStart.current;
          const end = event.changedTouches[0]?.clientX;
          touchStart.current = null;
          if (start === null || end === undefined || Math.abs(start - end) < 42) return;
          select(index + (start > end ? 1 : -1));
        }}
      >
        <div
          className="flex transition-transform duration-500 ease-out motion-reduce:transition-none"
          style={{ transform: `translateX(-${index * 100}%)` }}
        >
          {urls.map((url, currentIndex) => (
            <div key={`${url}-${currentIndex}`} className="relative aspect-[16/9] w-full shrink-0">
              {!loadedUrls.has(url) && !isVideoPath(url) && (
                <div className="absolute inset-0 animate-pulse bg-[color:var(--portal-surface-alt)]" />
              )}
              {isVideoPath(url) && !demoMode ? (
                <>
                  {/* Foto de capa por baixo do vídeo: o slide já nasce com a
                      imagem real enquanto o .mp4 (4MB) baixa — nunca mais o
                      retângulo cinza pulsante nem o quadro preto. O vídeo
                      entra por cima com fade quando o primeiro quadro chega. */}
                  <img
                    src={videoPosterUrl(url)}
                    alt=""
                    aria-hidden="true"
                    draggable={false}
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                  <video
                    src={url}
                  poster={videoPosterUrl(url)}
                  muted
                  loop={urls.length < 2}
                  autoPlay
                  playsInline
                  // Necessario para o autoplay dentro do iframe do mockup e
                  // para o video nao ser barrado por atributos ausentes.
                  controls={false}
                  disablePictureInPicture
                  disableRemotePlayback
                  preload="auto"
                  onEnded={() => {
                    if (urls.length > 1) select(index + 1);
                  }}
                  ref={(el) => {
                    videoRef.current = el;
                    if (el && el.readyState >= 2) {
                      setLoadedUrls((current) => {
                        if (current.has(url)) return current;
                        const next = new Set(current);
                        next.add(url);
                        return next;
                      });
                    }
                  }}
                  onLoadedData={() =>
                    setLoadedUrls((current) => {
                      if (current.has(url)) return current;
                      const next = new Set(current);
                      next.add(url);
                      return next;
                    })
                  }
                  onError={() =>
                    setLoadedUrls((current) => {
                      if (current.has(url)) return current;
                      const next = new Set(current);
                      next.add(url);
                      return next;
                    })
                  }
                  className={`relative h-full w-full object-cover transition-opacity duration-300 ${loadedUrls.has(url) ? "opacity-100" : "opacity-0"}`}
                  />
                </>
              ) : (
                <img
                // Imagem comum — ou a foto de capa do slide de vídeo na
                // demonstração (demoMode): o <video> só existe no portal
                // real; aqui o banner é a foto, sem baixar o .mp4.
                src={isVideoPath(url) ? videoPosterUrl(url) : url}
                alt={currentIndex === index ? alt : ""}
                loading={currentIndex === 0 ? "eager" : "lazy"}
                fetchPriority={currentIndex === 0 ? "high" : "auto"}
                decoding="async"
                sizes="(max-width: 768px) 100vw, 960px"
                ref={(el) => {
                  // Imagem servida do cache pode completar ANTES de o
                  // React ligar o onLoad (a pagina ja vem renderizada do
                  // servidor) — nesse caso o evento nunca dispara e o
                  // banner ficava invisivel (opacity-0) para sempre.
                  // O ref detecta a imagem ja completa na montagem.
                  if (el?.complete && el.naturalWidth > 0) {
                    setLoadedUrls((current) => {
                      if (current.has(url)) return current;
                      const next = new Set(current);
                      next.add(url);
                      return next;
                    });
                  }
                }}
                onLoad={() =>
                  setLoadedUrls((current) => {
                    if (current.has(url)) return current;
                    const next = new Set(current);
                    next.add(url);
                    return next;
                  })
                }
                onError={() =>
                  setLoadedUrls((current) => {
                    if (current.has(url)) return current;
                    const next = new Set(current);
                    next.add(url);
                    return next;
                  })
                }
                className={`h-full w-full object-cover transition-opacity duration-300 ${loadedUrls.has(url) ? "opacity-100" : "opacity-0"}`}
              />
              )}
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/25 via-transparent to-black/10" />
            </div>
          ))}
        </div>

        {hasNavigation && appearance.showArrows && (
          <>
            <button
              type="button"
              aria-label="Banner anterior"
              onClick={() => select(index - 1)}
              className="absolute left-3 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-full border border-[color:var(--portal-border)] bg-black/45 text-white opacity-0 backdrop-blur-sm transition-opacity hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100 max-sm:opacity-100"
            >
              <ChevronLeft className="size-5" />
            </button>
            <button
              type="button"
              aria-label="Próximo banner"
              onClick={() => select(index + 1)}
              className="absolute right-3 top-1/2 grid size-9 -translate-y-1/2 place-items-center rounded-full border border-[color:var(--portal-border)] bg-black/45 text-white opacity-0 backdrop-blur-sm transition-opacity hover:bg-black/65 focus-visible:opacity-100 group-hover:opacity-100 max-sm:opacity-100"
            >
              <ChevronRight className="size-5" />
            </button>
          </>
        )}

        {hasNavigation && appearance.showProgressBar && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/25">
            <div
              key={progressKey}
              className={
                appearance.autoplayEnabled && !currentIsVideo
                  ? "h-full origin-left animate-[portal-progress_linear_forwards]"
                  : "h-full w-full"
              }
              style={progressStyle}
            />
          </div>
        )}
      </div>

      {hasNavigation && appearance.showIndicators && (
        <div className="flex items-center justify-center gap-1.5" aria-label="Selecionar banner">
          {urls.map((url, currentIndex) => (
            <button
              key={`indicator-${url}-${currentIndex}`}
              type="button"
              aria-label={`Ver banner ${currentIndex + 1}`}
              aria-current={currentIndex === index}
              onClick={() => select(currentIndex)}
              className="h-1.5 rounded-full transition-all"
              style={{
                width: currentIndex === index ? "1.5rem" : "0.375rem",
                backgroundColor:
                  currentIndex === index ? theme.palette.indicator : `${theme.palette.faint}80`,
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}
