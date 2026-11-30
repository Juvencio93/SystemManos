import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useRef, useState, Suspense } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { requestPasswordReset } from "@/lib/password-reset.functions";
import { signupResellerFn } from "@/lib/reseller-signup.functions";
import { weakPasswordReason } from "@/lib/auth-errors";
import {
  formatDocument,
  formatPhone,
  isValidDocument,
  onlyDigits,
} from "@/lib/document-utils";

import { Eye, EyeOff, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import {
  supabase,
  ensureClientSession,
  registerClientSessionStart,
} from "@/integrations/supabase/client";
import { expiryMessage } from "@/integrations/supabase/session-limits";
import { signInFn, myRoleFn } from "@/integrations/supabase/auth-session.functions";
import { mfaVerifyFn } from "@/integrations/supabase/mfa.functions";
import { LOGIN_RATE_LIMIT_MESSAGE } from "@/integrations/supabase/login-rate-limit";
import { TurnstileWidget, isTurnstileEnabled } from "@/components/turnstile-widget";
import {
  MFA_INVALID_CODE_MESSAGE,
  MFA_PENDING_EXPIRED_MESSAGE,
  MFA_VERIFY_RATE_LIMIT_MESSAGE,
} from "@/integrations/supabase/mfa";
import sidebarLogo from "@/assets/manostech-sidebar-logo.svg";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Entrar | Manos Tech Plataforma de Marketing Inteligente" },
      {
        name: "description",
        content:
          "Acesse o painel Manos Tech para gerenciar campanhas, filiais e leads captados pelo Wi-Fi.",
      },
      { property: "og:title", content: "Entrar | Manos Tech Plataforma de Marketing Inteligente" },
      {
        property: "og:description",
        content:
          "Acesse o painel Manos Tech para gerenciar campanhas, filiais e leads captados pelo Wi-Fi.",
      },
    ],
  }),
  component: AuthPage,
});

const credentials = z.object({
  email: z.string().trim().email("E-mail inválido").max(255),
  password: z.string().min(6, "A senha deve ter ao menos 6 caracteres").max(72),
});

type AuthMode = "login" | "forgot" | "reset" | "revenda";

function AuthPage() {
  const navigate = useNavigate();
  // ?expired=idle|max vem do redirect de expireLocalSession (sem
  // validateSearch na rota de propósito: não quebrar os links existentes
  // para /auth).
  const { expired: expiredParam, modo: modoParam } = Route.useSearch() as {
    expired?: unknown;
    modo?: unknown;
  };
  const expired = expiredParam === "idle" || expiredParam === "max" ? expiredParam : undefined;
  const requestResetFn = useServerFn(requestPasswordReset);
  const signupResellerServerFn = useServerFn(signupResellerFn);
  const signInServerFn = useServerFn(signInFn);
  const myRoleServerFn = useServerFn(myRoleFn);
  const mfaVerifyServerFn = useServerFn(mfaVerifyFn);
  const [ready, setReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem("manos:remember-me") !== "0";
  });
  // Anti-bot (Turnstile, item 12 da auditoria): um token por formulário.
  // O token é de uso único — depois de cada tentativa, o widget é
  // remontado (turnstileKey) para gerar um novo. Sem a site key
  // configurada o widget não renderiza e o envio segue sem token.
  const [loginToken, setLoginToken] = useState<string | null>(null);
  const [forgotToken, setForgotToken] = useState<string | null>(null);
  const [resetToken, setResetToken] = useState<string | null>(null);
  const [signupToken, setSignupToken] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  function resetTurnstile() {
    setLoginToken(null);
    setForgotToken(null);
    setResetToken(null);
    setSignupToken(null);
    setTurnstileKey((v) => v + 1);
  }
  // Erro de credenciais exibido inline (fixo, não some sozinho).
  const [loginError, setLoginError] = useState<string | null>(null);
  // 2FA do ADM (item 4 da auditoria): depois da senha, o login pode exigir
  // o código do autenticador — ou o cadastro dele (primeira vez).
  type MfaStep = { mode: "verify" } | { mode: "enroll"; qrCode: string; secret: string };
  const [mfaStep, setMfaStep] = useState<MfaStep | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  // UX parte 6: recuperação de senha (antes não existia nenhum caminho —
  // quem esquecia a senha ficava travado fora do painel).
  // ?modo=revenda abre direto o cadastro de Parceiro / Revendedor
  // (CTA da landing). Sem o parâmetro, a tela abre no login normal.
  const [mode, setMode] = useState<AuthMode>(modoParam === "revenda" ? "revenda" : "login");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  // Cadastro de Parceiro / Revendedor (auto-cadastro, Frente C).
  const [resellerName, setResellerName] = useState("");
  const [resellerPhone, setResellerPhone] = useState("");
  const [resellerDocument, setResellerDocument] = useState("");
  const [resellerPassword, setResellerPassword] = useState("");
  const [showResellerPassword, setShowResellerPassword] = useState(false);
  const [signupError, setSignupError] = useState<string | null>(null);

  // Sessão expirada pelos limites (redirect de expireLocalSession): mensagem
  // amigável uma única vez; depois limpa o parâmetro da URL.
  const expiredShown = useRef(false);
  useEffect(() => {
    if (expired && !expiredShown.current) {
      expiredShown.current = true;
      toast.info(expiryMessage(expired));
      navigate({ to: "/auth", search: {}, replace: true });
    }
  }, [expired, navigate]);

  useEffect(() => {
    // Até a hidratação concluir, o clique em "Entrar" viraria um submit nativo
    // (recarregava /auth sem autenticar). Só liberamos os botões depois disso.
    setReady(true);
    // Quem chega pelo link do e-mail de recuperação NÃO pode ser mandado
    // direto ao dashboard: precisa definir a nova senha primeiro.
    const recoveryLink =
      typeof window !== "undefined" && window.location.hash.includes("type=recovery");
    if (recoveryLink) setMode("reset");
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setMode("reset");
    });
    // Hidrata o client em memória a partir do cookie httpOnly antes de
    // decidir o redirect — sem isso, um reload em /auth com cookie válido
    // não redirecionaria ao dashboard. Revendedor já logado vai direto
    // aos créditos (mesmo destino do login); os demais, ao dashboard.
    void ensureClientSession().then(async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session || recoveryLink) return;
      const { role } = await myRoleServerFn().catch(() => ({ role: null }));
      navigate({ to: role === "revenda" ? "/creditos" : "/dashboard", replace: true });
    });
    return () => sub.subscription.unsubscribe();
  }, [navigate, myRoleServerFn]);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setLoginError(null);
    const parsed = credentials.safeParse({ email, password });
    if (!parsed.success) {
      setLoginError(parsed.error.issues[0]?.message ?? "Dados inválidos");
      return;
    }
    // Anti-bot: sem token (e com o widget ativo), nem chama o servidor.
    // Mensagem igual à de src/lib/turnstile.server.ts — manter em sync.
    if (isTurnstileEnabled() && !loginToken) {
      toast.error("Confirme que você não é um robô antes de continuar.");
      return;
    }
    setLoading(true);
    // Login no SERVIDOR: a sessão vai para um cookie httpOnly (ver
    // auth-session.functions.ts). A resposta hidrata o client em memória.
    // Para o ADM, a resposta pode ser a etapa do 2FA em vez da sessão.
    try {
      const result = await signInServerFn({
        data: { ...parsed.data, turnstileToken: loginToken ?? undefined },
      });
      if (result.kind === "session") {
        try {
          window.localStorage.setItem("manos:remember-me", rememberMe ? "1" : "0");
        } catch {
          // Sem armazenamento: a preferência só vale para esta sessão.
        }
        await supabase.auth.setSession(result.session);
        registerClientSessionStart(result.sessionStartedAt);
        setLoading(false);
        setLoginError(null);
        // Revendedor (só revenda, nunca ADM) cai direto nos créditos —
        // é onde estão saldo, validade, PIX e kits. Os demais, no dashboard.
        navigate({ to: result.role === "revenda" ? "/creditos" : "/dashboard", replace: true });
        return;
      }
      setMfaCode("");
      setMfaStep(
        result.kind === "mfa-verify"
          ? { mode: "verify" }
          : { mode: "enroll", qrCode: result.qrCode, secret: result.secret },
      );
    } catch (err) {
      setLoading(false);
      // O token do Turnstile é de uso único: tentativa consumida, gera outro.
      resetTurnstile();
      // O bloqueio anti-força-bruta tem mensagem própria (neutra: não
      // revela se o e-mail existe) e continua no toast; erro de
      // credenciais vai para o aviso inline fixo acima do formulário.
      // Erro do Turnstile (mensagem com "robô") também vai para o toast —
      // nunca como "senha incorreta".
      const message = err instanceof Error ? err.message : "";
      if (message === LOGIN_RATE_LIMIT_MESSAGE || message.includes("robô")) {
        toast.error(message);
      } else {
        setLoginError("E-mail ou senha incorretos. Tente novamente.");
      }
      return;
    }
    setLoading(false);
  }

  async function handleMfaVerify(e: React.FormEvent) {
    e.preventDefault();
    if (!/^\d{6}$/.test(mfaCode)) {
      toast.error("Digite o código de 6 dígitos do app autenticador.");
      return;
    }
    setLoading(true);
    try {
      const { session, sessionStartedAt } = await mfaVerifyServerFn({ data: { code: mfaCode } });
      await supabase.auth.setSession(session);
      registerClientSessionStart(sessionStartedAt);
    } catch (err) {
      setLoading(false);
      const message = err instanceof Error ? err.message : "";
      if (message === MFA_PENDING_EXPIRED_MESSAGE) {
        // A etapa expirou (10 min): volta pro login com e-mail e senha.
        setMfaStep(null);
        setMfaCode("");
      } else {
        setMfaCode("");
      }
      toast.error(
        message === MFA_PENDING_EXPIRED_MESSAGE ||
          message === MFA_VERIFY_RATE_LIMIT_MESSAGE ||
          message === MFA_INVALID_CODE_MESSAGE
          ? message
          : "Não foi possível verificar o código. Tente de novo.",
      );
      return;
    }
    setLoading(false);
    navigate({ to: "/dashboard", replace: true });
  }

  async function handleResellerSignup(e: React.FormEvent) {
    e.preventDefault();
    setSignupError(null);
    const name = resellerName.trim();
    const phoneDigits = onlyDigits(resellerPhone);
    const documentDigits = onlyDigits(resellerDocument);
    if (name.length < 2) {
      setSignupError("Informe seu nome completo ou a razão social.");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setSignupError("Informe um e-mail válido.");
      return;
    }
    if (phoneDigits.length < 10 || phoneDigits.length > 11) {
      setSignupError("Informe um WhatsApp válido com DDD.");
      return;
    }
    if (!isValidDocument(resellerDocument)) {
      setSignupError("CPF ou CNPJ inválido. Confira os números.");
      return;
    }
    const weak = weakPasswordReason(resellerPassword);
    if (weak) {
      setSignupError(weak);
      return;
    }
    // Anti-bot: sem token (e com o widget ativo), nem chama o servidor.
    if (isTurnstileEnabled() && !signupToken) {
      toast.error("Confirme que você não é um robô antes de continuar.");
      return;
    }
    setLoading(true);
    try {
      const result = await signupResellerServerFn({
        data: {
          name,
          email: email.trim(),
          phone: resellerPhone,
          document: resellerDocument,
          password: resellerPassword,
          turnstileToken: signupToken ?? undefined,
        },
      });
      if (result.alreadyExists) {
        setLoading(false);
        resetTurnstile();
        toast.info("Você já tem cadastro — entre com seu e-mail e senha.");
        setMode("login");
        return;
      }
      if (result.kind === "session") {
        await supabase.auth.setSession(result.session);
        registerClientSessionStart(result.sessionStartedAt);
        setLoading(false);
        toast.success("Conta criada! Bem-vindo ao Portal do Parceiro.");
        navigate({ to: "/revendas", replace: true });
        return;
      }
      setLoading(false);
      setMode("login");
    } catch (err) {
      setLoading(false);
      resetTurnstile();
      const message = err instanceof Error ? err.message : "";
      if (message.includes("robô")) {
        toast.error(message);
      } else {
        setSignupError(message || "Não foi possível criar sua conta. Tente de novo.");
      }
    }
  }

  async function handleForgot(e: React.FormEvent) {
    e.preventDefault();
    const parsedEmail = z.string().trim().email("E-mail inválido").max(255).safeParse(email);
    if (!parsedEmail.success) {
      toast.error(parsedEmail.error.issues[0]?.message ?? "E-mail inválido");
      return;
    }
    // Anti-bot: sem token (e com o widget ativo), nem chama o servidor.
    if (isTurnstileEnabled() && !forgotToken) {
      toast.error("Confirme que você não é um robô antes de continuar.");
      return;
    }
    setLoading(true);
    // Fluxo com aprovação (2026-10-20): o pedido NÃO dispara e-mail —
    // registra uma solicitação que o ADM aprova no painel ou pelo
    // Hermes, e o link é enviado ao cliente pela equipe.
    try {
      await requestResetFn({
        data: { email: parsedEmail.data, turnstileToken: forgotToken ?? undefined },
      });
    } catch {
      setLoading(false);
      resetTurnstile();
      toast.error("Não foi possível registrar o pedido agora. Tente de novo em instantes.");
      return;
    }
    setLoading(false);
    resetTurnstile();
    // Mensagem neutra de propósito: não confirmamos se o e-mail existe.
    toast.success(
      "Pedido registrado! Se este e-mail tiver uma conta, nossa equipe vai te enviar o link de redefinição.",
    );
    setMode("login");
  }

  async function handleReset(e: React.FormEvent) {
    e.preventDefault();
    if (newPassword.length < 6 || newPassword.length > 72) {
      toast.error("A nova senha deve ter entre 6 e 72 caracteres.");
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error("As senhas não conferem.");
      return;
    }
    // Anti-bot: o login que estabelece a sessão após a troca também passa
    // pelo Turnstile (o token vem do widget deste formulário).
    if (isTurnstileEnabled() && !resetToken) {
      toast.error("Confirme que você não é um robô antes de continuar.");
      return;
    }
    setLoading(true);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      setLoading(false);
      toast.error("Não foi possível salvar a nova senha. Abra o link do e-mail de novo.");
      return;
    }
    // A troca via link de recuperação autenticou só o client em memória;
    // estabelece a sessão no servidor (cookie httpOnly) com a nova senha.
    // Sem isso, o dashboard carregaria sem sessão nas server functions.
    try {
      const { data: userData } = await supabase.auth.getUser();
      const recoveryEmail = userData.user?.email ?? email;
      if (recoveryEmail) {
        const result = await signInServerFn({
          data: {
            email: recoveryEmail,
            password: newPassword,
            turnstileToken: resetToken ?? undefined,
          },
        });
        if (result.kind === "session") {
          await supabase.auth.setSession(result.session);
          registerClientSessionStart(result.sessionStartedAt);
          setLoading(false);
          toast.success("Senha atualizada! Bem-vindo de volta.");
          navigate({ to: result.role === "revenda" ? "/creditos" : "/dashboard", replace: true });
          return;
        }
        // ADM com 2FA: segue para a etapa do código (ou do cadastro).
        setMfaCode("");
        setMfaStep(
          result.kind === "mfa-verify"
            ? { mode: "verify" }
            : { mode: "enroll", qrCode: result.qrCode, secret: result.secret },
        );
        setLoading(false);
        toast.success("Senha atualizada! Agora confirme o código do autenticador.");
        return;
      }
    } catch {
      // Se falhar, o login manual com a nova senha resolve.
    }
    setLoading(false);
    toast.success("Senha atualizada! Bem-vindo de volta.");
    navigate({ to: "/dashboard", replace: true });
  }

  return (
    <Suspense>
      <div className="grid min-h-screen lg:grid-cols-2">
        <div className="relative hidden flex-col items-center justify-center overflow-hidden p-12 lg:flex">
          <div className="relative max-w-md text-center">
            <h2 className="text-4xl font-display font-black leading-tight tracking-tighter">
              Seu Wi-Fi agora é <span className="text-gradient">seu melhor vendedor.</span>
            </h2>
            <p className="mt-4 text-base text-slate-300">
              Matriz, filiais e eventos em uma única base: campanhas, leads, CRM e inteligência
              comercial em tempo real.
            </p>
          </div>
          <p className="absolute bottom-12 left-12 text-xs text-muted-foreground">Manos Tech Solução em Marketing</p>
        </div>

        <div className="flex items-center justify-center p-0 sm:p-6">
          <div className="w-full max-w-sm glass-panel min-h-screen rounded-none border-primary/20 p-8 text-center shadow-none sm:min-h-0 sm:rounded-3xl sm:shadow-[0_20px_60px_rgba(0,0,0,0.5),0_0_40px_rgba(0,255,255,0.05)]">
            <div className="mb-8 flex flex-col items-center">
              <img src={sidebarLogo} alt="Manos Tech" className="h-14 w-auto mb-6" />
              <h2 className="text-lg font-display font-black text-foreground mb-3 tracking-tight">
                A inteligência por trás do seu Wi-Fi corporativo
              </h2>
              <p className="text-sm text-muted-foreground leading-relaxed">
                {mode === "revenda"
                  ? "Crie sua conta de parceiro e comece a oferecer a ManosTech para os seus clientes."
                  : "Acesso restrito. Use as credenciais fornecidas pela Manos Tech."}
              </p>
            </div>

            {mfaStep ? (
              <form onSubmit={handleMfaVerify} className="space-y-5 text-left">
                <div className="text-center">
                  <h3 className="font-display text-base font-black tracking-tight">
                    {mfaStep.mode === "verify"
                      ? "Verificação em duas etapas"
                      : "Ative a verificação em duas etapas"}
                  </h3>
                  <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
                    {mfaStep.mode === "verify"
                      ? "Digite o código de 6 dígitos do seu app autenticador."
                      : "Escaneie o código abaixo no seu app autenticador (Google Authenticator, Authy ou similar) e digite o código gerado para concluir."}
                  </p>
                </div>
                {mfaStep.mode === "enroll" ? (
                  <div className="space-y-3">
                    <div className="mx-auto w-fit rounded-2xl bg-white p-3">
                      <div
                        className="[&_svg]:block [&_svg]:size-44"
                        dangerouslySetInnerHTML={{ __html: mfaStep.qrCode }}
                      />
                    </div>
                    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3">
                      <p className="text-xs text-muted-foreground">
                        Não consegue escanear? Digite este código no app:
                      </p>
                      <p className="mt-1 break-all font-mono text-sm font-bold tracking-wider text-foreground">
                        {mfaStep.secret}
                      </p>
                    </div>
                  </div>
                ) : null}
                <div className="flex justify-center">
                  <InputOTP maxLength={6} value={mfaCode} onChange={setMfaCode}>
                    <InputOTPGroup>
                      {[0, 1, 2, 3, 4, 5].map((i) => (
                        <InputOTPSlot key={i} index={i} />
                      ))}
                    </InputOTPGroup>
                  </InputOTP>
                </div>
                <Button type="submit" className="w-full shadow-glow" disabled={loading || !ready}>
                  {loading ? "Verificando..." : "Verificar código"}
                </Button>
                <p className="text-center">
                  <button
                    type="button"
                    onClick={() => {
                      setMfaStep(null);
                      setMfaCode("");
                    }}
                    className="text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                  >
                    Voltar ao login
                  </button>
                </p>
              </form>
            ) : mode === "login" ? (
              <form onSubmit={handleSignIn} className="space-y-5 text-left">
                {loginError ? (
                  <div
                    role="alert"
                    className="animate-in fade-in slide-in-from-top-2 duration-300 rounded-xl border border-red-500/30 bg-red-950/50 px-4 py-3 text-center text-sm text-red-300"
                  >
                    {loginError}
                  </div>
                ) : null}
                <div className="space-y-2.5">
                  <Label htmlFor="email" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">E-mail</Label>
                  <Input
                    id="email"
                    type="email"
                    value={email}
                    onChange={(e) => { setEmail(e.target.value); setLoginError(null); }}
                    required
                    className="transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="password" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">Senha</Label>
                  <div className="relative">
                    <Input
                      id="password"
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => { setPassword(e.target.value); setLoginError(null); }}
                      required
                      className="pr-11 transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={showPassword ? "Ocultar senha" : "Mostrar senha"}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-cyan-400"
                    >
                      {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                </div>
                <div className="flex items-center justify-between">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      checked={rememberMe}
                      onCheckedChange={(v) => setRememberMe(v === true)}
                      aria-label="Lembrar de mim"
                    />
                    Lembrar de mim
                  </label>
                  <button
                    type="button"
                    onClick={() => setMode("forgot")}
                    className="text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-cyan-400 hover:underline"
                  >
                    Esqueci minha senha
                  </button>
                </div>
                <TurnstileWidget
                  key={`login-${turnstileKey}`}
                  onToken={setLoginToken}
                />
                <Button type="submit" className="w-full shadow-glow" disabled={loading || !ready}>
                  {loading ? (
                    <Loader2 className="size-4 animate-spin" aria-label="Entrando..." />
                  ) : ready ? (
                    "Entrar"
                  ) : (
                    "Carregando..."
                  )}
                </Button>
                <p className="text-center">
                  <button
                    type="button"
                    onClick={() => setMode("revenda")}
                    className="text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-cyan-400 hover:underline"
                  >
                    Quero ser parceiro / revendedor
                  </button>
                </p>
              </form>
            ) : mode === "revenda" ? (
              <form onSubmit={handleResellerSignup} className="space-y-5 text-left">
                <div className="text-center">
                  <h3 className="font-display text-base font-black tracking-tight">
                    Cadastro de Parceiro / Revendedor
                  </h3>
                  <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
                    O cadastro é grátis. Os créditos para ativar clientes são comprados depois,
                    via PIX, quando você quiser.
                  </p>
                </div>
                {signupError ? (
                  <div
                    role="alert"
                    className="animate-in fade-in slide-in-from-top-2 duration-300 rounded-xl border border-red-500/30 bg-red-950/50 px-4 py-3 text-center text-sm text-red-300"
                  >
                    {signupError}
                  </div>
                ) : null}
                <div className="space-y-2.5">
                  <Label htmlFor="reseller-name" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">Nome completo / razão social</Label>
                  <Input
                    id="reseller-name"
                    type="text"
                    value={resellerName}
                    onChange={(e) => { setResellerName(e.target.value); setSignupError(null); }}
                    required
                    autoComplete="name"
                    className="transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="reseller-email" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">E-mail</Label>
                  <Input
                    id="reseller-email"
                    type="email"
                    value={email}
                    onChange={(e) => { setEmail(e.target.value); setSignupError(null); }}
                    required
                    autoComplete="email"
                    className="transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="reseller-phone" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">WhatsApp / telefone</Label>
                  <Input
                    id="reseller-phone"
                    type="tel"
                    value={resellerPhone}
                    onChange={(e) => { setResellerPhone(formatPhone(e.target.value)); setSignupError(null); }}
                    required
                    autoComplete="tel"
                    placeholder="(00) 00000-0000"
                    className="transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="reseller-document" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">CPF ou CNPJ</Label>
                  <Input
                    id="reseller-document"
                    type="text"
                    inputMode="numeric"
                    value={resellerDocument}
                    onChange={(e) => { setResellerDocument(formatDocument(e.target.value)); setSignupError(null); }}
                    required
                    placeholder="000.000.000-00"
                    className="transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="reseller-password" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">Senha</Label>
                  <div className="relative">
                    <Input
                      id="reseller-password"
                      type={showResellerPassword ? "text" : "password"}
                      value={resellerPassword}
                      onChange={(e) => { setResellerPassword(e.target.value); setSignupError(null); }}
                      required
                      autoComplete="new-password"
                      className="pr-11 transition-all duration-300 focus-visible:border-cyan-400/70 focus-visible:ring-2 focus-visible:ring-cyan-400/30"
                    />
                    <button
                      type="button"
                      onClick={() => setShowResellerPassword((v) => !v)}
                      aria-label={showResellerPassword ? "Ocultar senha" : "Mostrar senha"}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-cyan-400"
                    >
                      {showResellerPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </button>
                  </div>
                  <p className="text-xs text-muted-foreground">Ao menos 8 caracteres, com letras e números.</p>
                </div>
                <TurnstileWidget
                  key={`signup-${turnstileKey}`}
                  onToken={setSignupToken}
                />
                <Button type="submit" className="w-full shadow-glow" disabled={loading || !ready}>
                  {loading ? (
                    <Loader2 className="size-4 animate-spin" aria-label="Criando conta..." />
                  ) : ready ? (
                    "Criar minha conta de parceiro"
                  ) : (
                    "Carregando..."
                  )}
                </Button>
                <p className="text-center">
                  <button
                    type="button"
                    onClick={() => setMode("login")}
                    className="text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                  >
                    Já tem conta? Entrar
                  </button>
                </p>
              </form>
            ) : mode === "forgot" ? (
              <form onSubmit={handleForgot} className="space-y-5 text-left">
                <p className="text-sm text-muted-foreground">
                  Informe seu e-mail: nossa equipe confirma o pedido e te envia o link para
                  criar uma nova senha.
                </p>
                <div className="space-y-2.5">
                  <Label htmlFor="email" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">E-mail</Label>
                  <Input
                    id="email"
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
                <TurnstileWidget
                  key={`forgot-${turnstileKey}`}
                  onToken={setForgotToken}
                />
                <Button type="submit" className="w-full shadow-glow" disabled={loading || !ready}>
                  {loading ? "Registrando..." : "Pedir redefinição de senha"}
                </Button>
                <p className="text-center">
                  <button
                    type="button"
                    onClick={() => setMode("login")}
                    className="text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                  >
                    Voltar para o login
                  </button>
                </p>
              </form>
            ) : (
              <form onSubmit={handleReset} className="space-y-5 text-left">
                <p className="text-sm text-muted-foreground">
                  Quase lá: defina sua nova senha para voltar ao painel.
                </p>
                <div className="space-y-2.5">
                  <Label htmlFor="new-password" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">Nova senha</Label>
                  <Input
                    id="new-password"
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2.5">
                  <Label htmlFor="confirm-password" className="text-[11px] font-black uppercase tracking-widest opacity-60 ml-1">Confirmar nova senha</Label>
                  <Input
                    id="confirm-password"
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    required
                  />
                </div>
                <TurnstileWidget
                  key={`reset-${turnstileKey}`}
                  onToken={setResetToken}
                />
                <Button type="submit" className="w-full shadow-glow" disabled={loading || !ready}>
                  {loading ? "Salvando..." : "Salvar nova senha"}
                </Button>
              </form>
            )}

            <nav
              aria-label="Informações legais"
              className="mt-7 flex flex-wrap justify-center gap-x-4 gap-y-2 border-t border-white/10 pt-5 text-xs text-muted-foreground"
            >
              <Link to="/termos-de-uso" className="transition-colors hover:text-cyan-400">
                Termos de Uso
              </Link>
              <Link to="/politica-de-privacidade" className="transition-colors hover:text-cyan-400">
                Política de Privacidade
              </Link>
              <Link to="/direitos-do-titular" className="transition-colors hover:text-cyan-400">
                Direitos do Titular
              </Link>
            </nav>
          </div>
        </div>
      </div>
    </Suspense>
  );
}
