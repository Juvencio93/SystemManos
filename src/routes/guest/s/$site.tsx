/**
 * Portal do visitante UniFi — `/guest/s/$site?ap=&id=&t=&url=&ssid=`.
 *
 * O AP UniFi redireciona o visitante para cá com o MAC dele (`id`), o MAC
 * do AP (`ap`), o SSID e a URL original. O portal roda 100% no nosso
 * domínio: o cadastro é o MESMO do portal MikroTik (LGPD, cidade,
 * verificação de idade) e só depois dele o backend autoriza o convidado
 * no controller (`authorize-guest`).
 *
 * Retenção (PR #231): com banner da campanha, a tela de sucesso segura o
 * visitante por até 10s ("Pular e conectar" depois de 3s); sem banner, o
 * redirecionamento é imediato. Se o controller não responder, o cadastro
 * já está salvo e o visitante vê uma tela amigável — não um erro técnico.
 */
import { useEffect, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { authorizeUnifiGuest, getUnifiGuestPortal } from "@/lib/unifi.functions";

const unifiGuestSearch = z.object({
  id: z.string().optional(),
  ap: z.string().optional(),
  t: z.string().optional(),
  url: z.string().optional(),
  ssid: z.string().optional(),
});

export const Route = createFileRoute("/guest/s/$site")({
  validateSearch: unifiGuestSearch,
  loaderDeps: ({ search }) => ({ ap: search.ap }),
  loader: async ({ params, deps }) => {
    const portal = await getUnifiGuestPortal({
      data: { site: params.site, apMac: deps.ap },
    });
    return { portal };
  },
  component: UnifiGuestPortalPage,
});

type UnifiPortalData = NonNullable<Awaited<ReturnType<typeof getUnifiGuestPortal>>>;

/** O loader devolve o portal normal ou a variante de ciclo suspenso. */
function isSuspendedUnifiPortal(
  portal: UnifiPortalData,
): portal is { suspended: true; companyName: string } {
  return "suspended" in portal;
}

function PortalShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-md rounded-2xl border bg-card p-6 shadow-lg sm:p-8">
        {children}
      </div>
    </div>
  );
}

function UnifiGuestPortalPage() {
  const { portal } = Route.useLoaderData();
  const search = Route.useSearch();
  const clientMac = search.id ?? null;
  const apMac = search.ap ?? null;
  const ssid = search.ssid ?? null;
  const originalUrl = search.url ?? null;
  const authorizeFn = useServerFn(authorizeUnifiGuest);

  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [city, setCity] = useState("");
  const [consent, setConsent] = useState(false);
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [ageGroup, setAgeGroup] = useState<"adult" | "minor">("adult");
  const [guardianName, setGuardianName] = useState("");
  const [guardianConsent, setGuardianConsent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<
    | { kind: "authorized"; redirectUrl: string | null }
    | { kind: "unreachable" }
    | { kind: "in_progress" }
    | null
  >(null);

  if (!portal) {
    return (
      <PortalShell>
        <h1 className="text-xl font-semibold">Wi-Fi indisponível no momento</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Não conseguimos identificar o Wi-Fi deste local. Avise a equipe do estabelecimento
          ou tente reconectar à rede.
        </p>
      </PortalShell>
    );
  }

  // Ciclo suspenso (Bloco 2): tela clara, sem formulário de check-in.
  if (isSuspendedUnifiPortal(portal)) {
    return (
      <PortalShell>
        <h1 className="text-xl font-semibold">Wi-Fi temporariamente suspenso</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          O Wi-Fi de {portal.companyName} está suspenso no momento. Fale com a equipe do
          estabelecimento para mais informações.
        </p>
      </PortalShell>
    );
  }

  if (!clientMac) {
    return (
      <PortalShell>
        <h1 className="text-xl font-semibold">Conecte-se ao Wi-Fi do local</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Esta página só funciona quando você abre pelo Wi-Fi de {portal.portal.companyName}.
          Reconecte à rede {ssid ? `(${ssid}) ` : ""}e tente de novo.
        </p>
      </PortalShell>
    );
  }

  if (result?.kind === "authorized") {
    return (
      <UnifiSuccess
        companyName={portal.portal.companyName}
        bannerUrl={portal.portal.bannerUrls[0] ?? null}
        campaignName={portal.portal.campaignName}
        campaignDescription={portal.portal.campaignDescription}
        redirectUrl={result.redirectUrl}
      />
    );
  }

  if (result?.kind === "unreachable") {
    return (
      <PortalShell>
        <h1 className="text-xl font-semibold">Seu cadastro foi salvo</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          O Wi-Fi não liberou agora — o controller do local não respondeu. Avise a equipe
          ou tente em 1 minuto.
        </p>
        <Button className="mt-6 w-full" onClick={() => setResult(null)}>
          Tentar de novo
        </Button>
      </PortalShell>
    );
  }

  if (result?.kind === "in_progress") {
    return (
      <PortalShell>
        <h1 className="text-xl font-semibold">Já estamos liberando seu acesso...</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Detectamos outra tentativa em andamento. Aguarde alguns segundos e tente de novo.
        </p>
        <Button className="mt-6 w-full" onClick={() => setResult(null)}>
          Tentar de novo
        </Button>
      </PortalShell>
    );
  }

  const submit = async () => {
    setError(null);
    if (fullName.trim().length < 3) {
      setError("Informe seu nome completo.");
      return;
    }
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8) {
      setError("Informe um WhatsApp válido (só números).");
      return;
    }
    if (city.trim().length < 2) {
      setError("Informe sua cidade.");
      return;
    }
    if (!consent) {
      setError("É necessário aceitar a política de privacidade (LGPD).");
      return;
    }
    if (ageGroup === "minor") {
      if (guardianName.trim().length < 3) {
        setError("Informe o nome do responsável.");
        return;
      }
      if (!guardianConsent) {
        setError("O responsável precisa autorizar.");
        return;
      }
    }
    setBusy(true);
    try {
      const userAgent =
        typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 400) : undefined;
      const deviceType = userAgent
        ? /mobile|android|iphone|ipad/i.test(userAgent)
          ? "mobile"
          : "desktop"
        : undefined;
      const response = await authorizeFn({
        data: {
          site: portal.site.siteName,
          clientMac,
          apMac: apMac ?? undefined,
          ssid: ssid ?? undefined,
          originalUrl: originalUrl ?? undefined,
          fullName: fullName.trim(),
          phone: digits,
          countryCode: "+55",
          city: city.trim(),
          consent,
          marketingConsent,
          ageGroup,
          guardianName: guardianName.trim(),
          guardianConsent,
          deviceType,
          userAgent,
        },
      });
      if (response.inProgress) {
        setResult({ kind: "in_progress" });
      } else if (response.controllerUnreachable) {
        setResult({ kind: "unreachable" });
      } else {
        setResult({ kind: "authorized", redirectUrl: response.redirectUrl });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível conectar. Tente de novo.");
    } finally {
      setBusy(false);
    }
  };

  const bannerUrl = portal.portal.bannerUrls[0] ?? null;

  return (
    <PortalShell>
      {portal.portal.logoUrl ? (
        <img
          src={portal.portal.logoUrl}
          alt={portal.portal.companyName}
          className="mx-auto h-16 w-auto object-contain"
        />
      ) : null}
      <h1 className="mt-4 text-center text-xl font-semibold">
        Wi-Fi de {portal.portal.companyName}
      </h1>
      {portal.portal.campaignName ? (
        <p className="mt-1 text-center text-sm text-muted-foreground">
          {portal.portal.campaignName}
        </p>
      ) : null}
      {bannerUrl ? (
        <img
          src={bannerUrl}
          alt={portal.portal.campaignDescription ?? "Oferta do local"}
          className="mt-4 w-full rounded-xl object-cover"
        />
      ) : null}

      <div className="mt-6 grid gap-4">
        <div className="grid gap-2">
          <Label htmlFor="unifi-full-name">Nome completo *</Label>
          <Input
            id="unifi-full-name"
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
            placeholder="Seu nome"
            autoComplete="name"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="unifi-phone">WhatsApp (só números) *</Label>
          <Input
            id="unifi-phone"
            value={phone}
            onChange={(event) => setPhone(event.target.value.replace(/\D/g, ""))}
            placeholder="Ex.: 47999998888"
            inputMode="numeric"
            autoComplete="tel"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="unifi-city">Cidade *</Label>
          <Input
            id="unifi-city"
            value={city}
            onChange={(event) => setCity(event.target.value)}
            placeholder="Sua cidade"
            autoComplete="address-level2"
          />
        </div>
        <div className="grid gap-2">
          <Label>Você tem 18 anos ou mais? *</Label>
          <Select
            value={ageGroup}
            onValueChange={(value) => setAgeGroup(value === "minor" ? "minor" : "adult")}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="adult">Sim, tenho 18 anos ou mais</SelectItem>
              <SelectItem value="minor">Não, sou menor de 18 anos</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {ageGroup === "minor" ? (
          <>
            <div className="grid gap-2">
              <Label htmlFor="unifi-guardian">Nome do responsável *</Label>
              <Input
                id="unifi-guardian"
                value={guardianName}
                onChange={(event) => setGuardianName(event.target.value)}
                placeholder="Nome do responsável"
              />
            </div>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <Checkbox
                checked={guardianConsent}
                onCheckedChange={(checked) => setGuardianConsent(checked === true)}
                className="mt-0.5"
              />
              <span>
                O responsável autoriza meu cadastro e o uso do Wi-Fi *
                <span className="block text-xs text-muted-foreground">
                  Menor de 18 anos só conecta com a autorização do responsável.
                </span>
              </span>
            </label>
          </>
        ) : null}
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <Checkbox
            checked={consent}
            onCheckedChange={(checked) => setConsent(checked === true)}
            className="mt-0.5"
          />
          <span>
            Aceito a política de privacidade (LGPD) *
            <span className="block text-xs text-muted-foreground">
              Seus dados (nome, WhatsApp e cidade) são usados só para o acesso ao Wi-Fi e o
              contato do local.
            </span>
          </span>
        </label>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <Checkbox
            checked={marketingConsent}
            onCheckedChange={(checked) => setMarketingConsent(checked === true)}
            className="mt-0.5"
          />
          <span>
            Quero receber ofertas e novidades no WhatsApp
            <span className="block text-xs text-muted-foreground">
              Opcional. Você pode sair a qualquer momento respondendo SAIR.
            </span>
          </span>
        </label>
      </div>

      {error ? (
        <p role="alert" className="mt-4 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <Button className="mt-6 w-full" size="lg" disabled={busy} onClick={submit}>
        {busy ? "Conectando..." : "Conectar ao Wi-Fi"}
      </Button>
    </PortalShell>
  );
}

/**
 * Tela de sucesso com a retenção da oferta (PR #231): com banner, segura o
 * visitante por até 10s (pular depois de 3s); sem banner nem URL de destino,
 * só confirma a conexão.
 */
function UnifiSuccess({
  companyName,
  bannerUrl,
  campaignName,
  campaignDescription,
  redirectUrl,
}: {
  companyName: string;
  bannerUrl: string | null;
  campaignName: string | null;
  campaignDescription: string | null;
  redirectUrl: string | null;
}) {
  const hasOffer = Boolean(bannerUrl);
  const [secondsLeft, setSecondsLeft] = useState(hasOffer ? 10 : 0);
  const [canSkip, setCanSkip] = useState(false);

  useEffect(() => {
    if (!hasOffer) {
      const timer = setTimeout(() => {
        if (redirectUrl) window.location.href = redirectUrl;
      }, 700);
      return () => clearTimeout(timer);
    }
    const interval = setInterval(() => {
      setSecondsLeft((value) => Math.max(0, value - 1));
    }, 1000);
    const skipTimer = setTimeout(() => setCanSkip(true), 3000);
    return () => {
      clearInterval(interval);
      clearTimeout(skipTimer);
    };
  }, [hasOffer, redirectUrl]);

  useEffect(() => {
    if (hasOffer && secondsLeft === 0 && redirectUrl) {
      window.location.href = redirectUrl;
    }
  }, [hasOffer, secondsLeft, redirectUrl]);

  const go = () => {
    if (redirectUrl) window.location.href = redirectUrl;
  };

  return (
    <PortalShell>
      <h1 className="text-center text-xl font-semibold">Você está conectado!</h1>
      <p className="mt-1 text-center text-sm text-muted-foreground">
        Wi-Fi de {companyName} liberado.
      </p>
      {bannerUrl ? (
        <img
          src={bannerUrl}
          alt={campaignDescription ?? campaignName ?? "Oferta do local"}
          className="mt-4 w-full rounded-xl object-cover"
        />
      ) : null}
      {campaignName ? (
        <p className="mt-3 text-center text-sm font-medium">{campaignName}</p>
      ) : null}
      {campaignDescription ? (
        <p className="mt-1 text-center text-sm text-muted-foreground">{campaignDescription}</p>
      ) : null}
      {hasOffer && redirectUrl ? (
        <>
          <p className="mt-4 text-center text-sm text-muted-foreground">
            Você será redirecionado em {secondsLeft}s
          </p>
          <Button className="mt-3 w-full" disabled={!canSkip} onClick={go}>
            {canSkip ? "Pular e conectar" : "Conectar e Ver Oferta"}
          </Button>
        </>
      ) : redirectUrl ? (
        <p className="mt-4 text-center text-sm text-muted-foreground">Conectando...</p>
      ) : (
        <p className="mt-4 text-center text-sm text-muted-foreground">
          Já pode usar o Wi-Fi à vontade.
        </p>
      )}
    </PortalShell>
  );
}
