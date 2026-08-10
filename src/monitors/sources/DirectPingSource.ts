import net from "net";
import https from "https";
import { getLogger } from "../../logger";
import {
  SourceResult,
  SourceStatus,
  SRC_ONLINE, SRC_UNSTABLE, SRC_OFFLINE, SRC_UNKNOWN,
} from "../types";
import { axiosGetWithRetry, getRandomUserAgent } from "./utils";

const log = getLogger("DirectPing");

// ── Endpoints WSDL estaduais da SEFAZ ────────────────────────────────────────
const DIRECT_URLS: Record<string, { "NF-e": string; "NFC-e": string }> = {
  SP:   { "NF-e": "https://nfe.fazenda.sp.gov.br/ws/nfestatusservico4.asmx",    "NFC-e": "https://nfce.fazenda.sp.gov.br/ws/NFeStatusServico4.asmx" },
  RS:   { "NF-e": "https://nfe.svrs.rs.gov.br/ws/NFeStatusServico4/NFeStatusServico4.asmx",  "NFC-e": "https://nfce.svrs.rs.gov.br/ws/NFeStatusServico4/NFeStatusServico4.asmx" },
  SVRS: { "NF-e": "https://nfe.svrs.rs.gov.br/ws/NFeStatusServico4/NFeStatusServico4.asmx",  "NFC-e": "https://nfce.svrs.rs.gov.br/ws/NFeStatusServico4/NFeStatusServico4.asmx" },
  GO:   { "NF-e": "https://nfe.sefaz.go.gov.br/nfe/services/NFeStatusServico4",  "NFC-e": "https://nfe.sefaz.go.gov.br/nfe/services/NFeStatusServico4" },
  MG:   { "NF-e": "https://nfe.fazenda.mg.gov.br/nfe2/services/NFeStatusServico4", "NFC-e": "https://nfce.fazenda.mg.gov.br/nfe2/services/NFeStatusServico4" },
  PR:   { "NF-e": "https://nfe.sefa.pr.gov.br/nfe/NFeStatusServico4",            "NFC-e": "https://nfce.sefa.pr.gov.br/nfce/NFeStatusServico4" },
  BA:   { "NF-e": "https://nfe.sefaz.ba.gov.br/webservices/NFeStatusServico4/NFeStatusServico4.asmx", "NFC-e": "https://nfe.sefaz.ba.gov.br/webservices/NFeStatusServico4/NFeStatusServico4.asmx" },
  AM:   { "NF-e": "https://nfe.sefaz.am.gov.br/services-nfe/services/NFeStatusServico4", "NFC-e": "https://nfce.sefaz.am.gov.br/services-nfe/services/NFeStatusServico4" },
  CE:   { "NF-e": "https://nfe.sefaz.ce.gov.br/nfe4/services/NFeStatusServico4", "NFC-e": "https://nfe.sefaz.ce.gov.br/nfe4/services/NFeStatusServico4" },
  PE:   { "NF-e": "https://nfe.sefaz.pe.gov.br/nfe-service/services/NFeStatusServico4", "NFC-e": "https://nfe.sefaz.pe.gov.br/nfe-service/services/NFeStatusServico4" },
  MS:   { "NF-e": "https://nfe.sefaz.ms.gov.br/ws/NFeStatusServico4",            "NFC-e": "https://nfce.sefaz.ms.gov.br/ws/NFeStatusServico4" },
  MT:   { "NF-e": "https://nfe.sefaz.mt.gov.br/nfews/v4/services/NFeStatusServico4", "NFC-e": "https://nfce.sefaz.mt.gov.br/nfews/v4/services/NFeStatusServico4" },
};

const TCP_TIMEOUT_MS  = 3_000;   // TCP SYN timeout — servidor caído responde em < 100ms; 3s é o suficiente
const HTTP_TIMEOUT_MS = 12_000;  // HTTPS GET timeout — tolerante o suficiente para servidores lentos

// ── Extrai host e porta de uma URL ────────────────────────────────────────────
function parseHostPort(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === "https:" ? 443 : 80),
  };
}

// ── Camada 1: TCP Socket puro na porta 443 ────────────────────────────────────
// Não faz TLS, não faz HTTP — só verifica se a porta está respondendo.
// SYN/ACK recebido = servidor process está vivo.
// Connection refused / timeout = servidor DOWN.
function tcpCheck(host: string, port: number): Promise<"up" | "down" | "timeout"> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("timeout");
    }, TCP_TIMEOUT_MS);

    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve("up");
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      // ECONNREFUSED = porta recusada = serviço não está escutando = DOWN
      resolve(err.code === "ECONNREFUSED" ? "down" : "timeout");
    });
  });
}

// ── Camada 2: HTTPS GET para verificar código HTTP ───────────────────────────
// Após TCP OK, tenta HTTPS GET para obter status HTTP real.
// Aceita qualquer código (validateStatus true) e interpreta abaixo.
async function httpCheck(url: string): Promise<{ status: number; elapsed: number } | null> {
  const start = Date.now();
  try {
    const res = await axiosGetWithRetry(url, {
      timeout: HTTP_TIMEOUT_MS,
      maxRedirects: 2,
      headers: { "User-Agent": getRandomUserAgent() },
      httpsAgent: new https.Agent({ rejectUnauthorized: false }),
      validateStatus: () => true,
    }, 0); // sem retry — TCP já confirmou que o servidor existe

    return { status: res.status, elapsed: Date.now() - start };
  } catch {
    return null; // ECONNRESET, EPROTO, timeout — interpretado pelo caller
  }
}

// ── Lógica principal por estado ───────────────────────────────────────────────
async function checkComponent(
  url: string,
  component: string,
  results: Map<string, SourceStatus>
): Promise<void> {
  const { host, port } = parseHostPort(url);

  // ─ Camada 1: TCP ─
  const tcpResult = await tcpCheck(host, port);

  if (tcpResult === "down") {
    // Porta 443 recusada = processo do servidor não está rodando
    results.set(component, SRC_OFFLINE);
    log.warn(`SEFAZ ${component} [TCP] porta ${port} recusada → OFFLINE`);
    return;
  }

  if (tcpResult === "timeout") {
    // TCP timeout = servidor unreachable ou completamente travado
    results.set(component, SRC_OFFLINE);
    log.warn(`SEFAZ ${component} [TCP] timeout ${TCP_TIMEOUT_MS}ms → OFFLINE`);
    return;
  }

  // TCP conectou → servidor está aceitando conexões
  // ─ Camada 2: HTTPS GET ─
  const httpResult = await httpCheck(url);

  if (httpResult === null) {
    // HTTPS falhou após TCP OK: o servidor encerrou o handshake antes do HTTP.
    // Isso é comportamento normal de servidores SEFAZ em acessos diretos — servidor está VIVO.
    results.set(component, SRC_ONLINE);
    log.info(`SEFAZ ${component} [TCP✅ / HTTP não disponível] → ONLINE`);
    return;
  }

  const { status, elapsed } = httpResult;

  if (status >= 500) {
    results.set(component, SRC_OFFLINE);
    log.warn(`SEFAZ ${component} [HTTP ${status}] ${elapsed}ms → OFFLINE`);
  } else if (status >= 400) {
    // HTTP 4xx = servidor respondendo mas rejeitou a requisição — servidor está VIVO
    results.set(component, SRC_ONLINE);
    log.info(`SEFAZ ${component} [HTTP ${status}] ${elapsed}ms → ONLINE`);
  } else if (elapsed > HTTP_TIMEOUT_MS * 0.8) {
    // HTTP 200 mas muito lento (>80% do timeout) = instável
    results.set(component, SRC_UNSTABLE);
    log.warn(`SEFAZ ${component} [HTTP ${status}] ${elapsed}ms — lento → INSTÁVEL`);
  } else {
    results.set(component, SRC_ONLINE);
    log.info(`SEFAZ ${component} [HTTP ${status}] ${elapsed}ms → ONLINE`);
  }
}

// ── Ponto de entrada público ──────────────────────────────────────────────────
export async function checkDirectPing(
  docType:    string,
  components: readonly string[]
): Promise<SourceResult> {
  const start = Date.now();
  const results = new Map<string, SourceStatus>();

  const activeComponents = components.filter(c => c in DIRECT_URLS);

  if (activeComponents.length === 0) {
    return { sourceName: "Ping Direto", status: SRC_UNKNOWN, detail: "Nenhum servidor mapeado", responseMs: null };
  }

  await Promise.all(
    activeComponents.map(component => {
      const urls = DIRECT_URLS[component];
      const url  = urls?.[docType as "NF-e" | "NFC-e"];
      if (!url) return Promise.resolve();
      return checkComponent(url, component, results);
    })
  );

  const elapsed     = Date.now() - start;
  const allStatuses = Array.from(results.values());

  if (allStatuses.length === 0) {
    return { sourceName: "Ping Direto", status: SRC_UNKNOWN, detail: "Falha em todos os servidores", responseMs: elapsed };
  }

  // Consolidação: qualquer OFFLINE → OFFLINE; qualquer INSTÁVEL → INSTÁVEL; senão ONLINE
  let finalStatus: SourceStatus = SRC_ONLINE;
  if (allStatuses.includes(SRC_OFFLINE))       finalStatus = SRC_OFFLINE;
  else if (allStatuses.includes(SRC_UNSTABLE)) finalStatus = SRC_UNSTABLE;

  const offlineStates  = Array.from(results.entries()).filter(([, s]) => s === SRC_OFFLINE).map(([n]) => n);
  const unstableStates = Array.from(results.entries()).filter(([, s]) => s === SRC_UNSTABLE).map(([n]) => n);

  let detail = "";
  if (offlineStates.length > 0)  detail += `Caídos: ${offlineStates.join(", ")}`;
  if (unstableStates.length > 0) { if (detail) detail += " | "; detail += `Lentos: ${unstableStates.join(", ")}`; }
  if (!detail) detail = `${results.size} servidor(es) normais`;

  return { sourceName: "Ping Direto", status: finalStatus, detail, responseMs: elapsed };
}
