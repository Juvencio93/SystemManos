import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { OPEN_PRE_SALE_EVENT, type PreSaleChatContext } from "@/lib/pre-sale-chat";

const DashboardDemo = lazy(() =>
  import("./dashboard-demo").then((module) => ({ default: module.DashboardDemo })),
);
const LandingSegmentsCalculator = lazy(() =>
  import("./landing-segments-calculator").then((module) => ({
    default: module.LandingSegmentsCalculator,
  })),
);
const WifiVisitantesDemo = lazy(() =>
  import("./wifi-visitantes-demo").then((module) => ({ default: module.WifiVisitantesDemo })),
);
const PreSaleForm = lazy(() =>
  import("./pre-sale-form").then((module) => ({ default: module.PreSaleForm })),
);
const CookieBanner = lazy(() =>
  import("./cookie-banner").then((module) => ({ default: module.CookieBanner })),
);

function DeferredSection({
  children,
  fallback,
  rootMargin = "700px 0px",
}: {
  children: ReactNode;
  fallback: ReactNode;
  rootMargin?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node || shouldLoad) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootMargin, shouldLoad]);

  return <div ref={ref}>{shouldLoad ? children : fallback}</div>;
}

function SectionPlaceholder({ className, id }: { className: string; id?: string }) {
  return <div id={id} aria-hidden="true" className={className} />;
}

export function DeferredDashboardDemo() {
  return (
    <DeferredSection
      fallback={
        <SectionPlaceholder className="min-h-[620px] rounded-3xl border border-white/[.07] bg-[#0B1118] sm:min-h-[560px]" />
      }
    >
      <Suspense
        fallback={
          <SectionPlaceholder className="min-h-[620px] rounded-3xl border border-white/[.07] bg-[#0B1118] sm:min-h-[560px]" />
        }
      >
        <DashboardDemo />
      </Suspense>
    </DeferredSection>
  );
}

export function DeferredLandingSegmentsCalculator() {
  return (
    <DeferredSection
      fallback={
        <SectionPlaceholder
          id="calculadora"
          className="min-h-[760px] scroll-mt-32 bg-[#070D13] sm:min-h-[640px]"
        />
      }
    >
      <Suspense
        fallback={
          <SectionPlaceholder
            id="calculadora"
            className="min-h-[760px] scroll-mt-32 bg-[#070D13] sm:min-h-[640px]"
          />
        }
      >
        <LandingSegmentsCalculator />
      </Suspense>
    </DeferredSection>
  );
}

export function DeferredWifiVisitantesDemo() {
  return (
    <DeferredSection
      fallback={
        <SectionPlaceholder className="min-h-[92px] rounded-2xl border border-white/[.08] bg-[#0B1118]" />
      }
      rootMargin="400px 0px"
    >
      <Suspense
        fallback={
          <SectionPlaceholder className="min-h-[92px] rounded-2xl border border-white/[.08] bg-[#0B1118]" />
        }
      >
        <WifiVisitantesDemo />
      </Suspense>
    </DeferredSection>
  );
}

function useIdleLoad(delay = 1200) {
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    let idleId = 0;
    const timer = window.setTimeout(() => {
      if ("requestIdleCallback" in window) {
        idleId = window.requestIdleCallback(() => setShouldLoad(true), { timeout: 2000 });
      } else {
        setShouldLoad(true);
      }
    }, delay);
    return () => {
      window.clearTimeout(timer);
      if (idleId && "cancelIdleCallback" in window) window.cancelIdleCallback(idleId);
    };
  }, [delay]);

  return [shouldLoad, setShouldLoad] as const;
}

export function DeferredPreSaleForm() {
  const [shouldLoad, setShouldLoad] = useIdleLoad();
  const pendingContext = useRef<PreSaleChatContext | undefined>(undefined);

  useEffect(() => {
    if (shouldLoad) return;
    const handleOpen = (event: Event) => {
      pendingContext.current = (event as CustomEvent<PreSaleChatContext>).detail;
      setShouldLoad(true);
    };
    window.addEventListener(OPEN_PRE_SALE_EVENT, handleOpen);
    return () => window.removeEventListener(OPEN_PRE_SALE_EVENT, handleOpen);
  }, [setShouldLoad, shouldLoad]);

  if (!shouldLoad) return null;
  return (
    <Suspense fallback={null}>
      <PreSaleForm initialContext={pendingContext.current} />
    </Suspense>
  );
}

export function DeferredCookieBanner() {
  const [shouldLoad] = useIdleLoad(1800);
  if (!shouldLoad) return null;
  return (
    <Suspense fallback={null}>
      <CookieBanner />
    </Suspense>
  );
}
