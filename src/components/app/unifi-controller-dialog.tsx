/**
 * Modal "Novo Controller UniFi" do /revendas.
 *
 * O revendedor cadastra o controller dele UMA vez: nome, URL HTTPS, tipo
 * (UniFi OS/UDM ou controller legado), usuário/senha do manostech-op e se
 * aceita certificado autoassinado. O botão "Testar Conexão" valida login +
 * leitura da versão antes de salvar — o erro exato do controller aparece
 * na tela, sem jargão.
 *
 * A credencial manostech-prov (admin) NÃO é cadastrada aqui: ela é
 * informada na hora de criar o site, no modal "Nova Empresa Cliente".
 */
import { useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useServerFn } from "@tanstack/react-start";
import {
  createUnifiController,
  testUnifiController,
  type TestUnifiControllerResult,
} from "@/lib/unifi-controllers.functions";

type UnifiControllerDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Para o ADM: escolher a revenda dona do controller. */
  resellers?: { id: string; name: string }[];
  /** Revenda do usuário (quando não é ADM). */
  defaultResellerId?: string | null;
  onDone: () => void;
};

export function UnifiControllerDialog({
  open,
  onOpenChange,
  resellers = [],
  defaultResellerId = null,
  onDone,
}: UnifiControllerDialogProps) {
  const isAdm = resellers.length > 0;
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [isUnifiOs, setIsUnifiOs] = useState(false);
  const [allowSelfSigned, setAllowSelfSigned] = useState(true);
  const [opUsername, setOpUsername] = useState("manostech-op");
  const [opPassword, setOpPassword] = useState("");
  const [resellerId, setResellerId] = useState(defaultResellerId ?? "");
  const [testResult, setTestResult] = useState<TestUnifiControllerResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);

  const createFn = useServerFn(createUnifiController);
  const testFn = useServerFn(testUnifiController);

  const close = () => {
    setName("");
    setBaseUrl("");
    setIsUnifiOs(false);
    setAllowSelfSigned(true);
    setOpUsername("manostech-op");
    setOpPassword("");
    setResellerId(defaultResellerId ?? "");
    setTestResult(null);
    setError(null);
    setBusy(false);
    setTesting(false);
    onOpenChange(false);
  };

  const testConnection = async () => {
    if (!baseUrl.trim() || !opUsername.trim() || !opPassword) {
      setError("Informe a URL, o usuário e a senha para testar.");
      return;
    }
    setError(null);
    setTestResult(null);
    setTesting(true);
    try {
      const result = await testFn({
        data: {
          baseUrl: baseUrl.trim(),
          isUnifiOs,
          allowSelfSigned,
          username: opUsername.trim(),
          password: opPassword,
        },
      });
      setTestResult(result);
      if (result.ok && result.isUnifiOs !== null && result.isUnifiOs !== isUnifiOs) {
        setIsUnifiOs(result.isUnifiOs);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível testar a conexão.");
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    if (!name.trim() || !baseUrl.trim() || !opUsername.trim() || !opPassword) {
      setError("Preencha nome, URL, usuário e senha do controller.");
      return;
    }
    if (isAdm && !resellerId) {
      setError("Escolha a revenda dona deste controller.");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await createFn({
        data: {
          resellerId: isAdm ? resellerId : undefined,
          name: name.trim(),
          baseUrl: baseUrl.trim(),
          isUnifiOs,
          allowSelfSigned,
          opUsername: opUsername.trim(),
          opPassword,
        },
      });
      toast.success("Controller UniFi cadastrado.");
      onDone();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível salvar o controller.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Novo Controller UniFi</DialogTitle>
          <p className="text-sm text-muted-foreground">
            Cadastre o controller na nuvem do provedor uma vez — cada empresa cliente vira um
            site dentro dele.
          </p>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          {isAdm ? (
            <div className="grid gap-2">
              <Label>Revenda dona do controller *</Label>
              <Select value={resellerId} onValueChange={setResellerId}>
                <SelectTrigger>
                  <SelectValue placeholder="Escolha a revenda" />
                </SelectTrigger>
                <SelectContent>
                  {resellers.map((reseller) => (
                    <SelectItem key={reseller.id} value={reseller.id}>
                      {reseller.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="grid gap-2">
            <Label>Nome do controller *</Label>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Ex.: Controller Cloud Provedor"
            />
          </div>
          <div className="grid gap-2">
            <Label>URL do controller (HTTPS) *</Label>
            <Input
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="Ex.: https://unifi.provedor.com.br:8443"
              className="font-mono"
            />
            <p className="text-xs text-muted-foreground">
              O endereço do painel do controller, com https. Sem IP público ou DDNS o painel
              não alcança o controller.
            </p>
          </div>
          <div className="grid gap-2">
            <Label>Tipo do controller *</Label>
            <Select
              value={isUnifiOs ? "unifi-os" : "legacy"}
              onValueChange={(value) => setIsUnifiOs(value === "unifi-os")}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="legacy">Controller instalado (Linux/Cloud Key)</SelectItem>
                <SelectItem value="unifi-os">UniFi OS (UDM / UDM-Pro / UDR)</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Se errar o tipo, o teste de conexão detecta sozinho e corrige.
            </p>
          </div>
          <div className="grid gap-2">
            <Label>Usuário de operação (manostech-op) *</Label>
            <Input
              value={opUsername}
              onChange={(event) => setOpUsername(event.target.value)}
              placeholder="manostech-op"
              className="font-mono"
            />
            <p className="text-xs text-muted-foreground">
              Usuário local do controller, só com permissão de hotspot (Hotspot Operator).
              Nunca use a senha do administrador aqui.
            </p>
          </div>
          <div className="grid gap-2">
            <Label>Senha do usuário de operação *</Label>
            <Input
              type="password"
              autoComplete="new-password"
              value={opPassword}
              onChange={(event) => setOpPassword(event.target.value)}
              placeholder="Senha do manostech-op"
            />
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <Checkbox
              checked={allowSelfSigned}
              onCheckedChange={(checked) => setAllowSelfSigned(checked === true)}
              className="mt-0.5"
            />
            <span>
              Aceitar certificado autoassinado deste controller
              <span className="block text-xs text-muted-foreground">
                Controller próprio quase sempre usa certificado autoassinado. Só vale para
                este controller.
              </span>
            </span>
          </label>

          <div>
            <Button
              type="button"
              variant="outline"
              disabled={testing || busy}
              onClick={testConnection}
            >
              {testing ? "Testando..." : "Testar Conexão com o Controller"}
            </Button>
            {testResult ? (
              testResult.ok ? (
                <p className="mt-2 rounded-lg bg-emerald-500/10 px-3 py-2 text-sm text-emerald-300">
                  Conexão OK
                  {testResult.version ? ` — controller versão ${testResult.version}` : ""}
                  {testResult.isUnifiOs ? " (UniFi OS)" : " (controller instalado)"}.
                </p>
              ) : (
                <p
                  role="alert"
                  className="mt-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  Não conectou: {testResult.error}
                </p>
              )
            ) : null}
          </div>
        </div>

        {error ? (
          <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancelar
          </Button>
          <Button disabled={busy || testing} onClick={save}>
            {busy ? "Salvando..." : "Salvar controller"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
