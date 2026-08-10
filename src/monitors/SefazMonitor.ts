/**
 * monitors/SefazMonitor.ts — Componente Orquestrador de Monitoramento SEFAZ
 *
 * ARQUITETURA DE TRIPLA VERIFICAÇÃO PONDERADA:
 * A cada ciclo de 60s, este monitor consulta em paralelo 3 fontes distintas:
 *
 *   1. Ping Direto TCP+HTTPS (Peso 3.5 — Dominante)
 *      Verifica conectividade direta aos servidores estaduais em 2 camadas:
 *      - Camada 1: TCP Socket na porta 443 (< 3s, verifica disponibilidade do serviço)
 *      - Camada 2: HTTPS GET para interpretar código HTTP retornado
 *      Elimina ambiguidade de conexão: se TCP respondeu, servidor está vivo.
 *
 *   2. Fazenda Nacional (Peso 2.0)
 *      Scraping do portal oficial do governo (até 30min de atraso).
 *
 *   3. Webmania v3 (Peso 1.5)
 *      API JSON pública com status por estado e tipo de documento.
 *
 * REGRAS DE CONSENSO (limiar = totalPeso / 2 = 3.5):
 *   - Ping Direto ONLINE (3.5) > limiar → mantém ONLINE sozinho (evita alarmes falsos)
 *   - Ping Direto OFFLINE (3.5) > limiar → detecta queda sozinho em < 3s
 *   - Fazenda + Webmania OFFLINE (3.5) > limiar → confirma queda mesmo sem ping
 */

import { BaseMonitor, FetchResult, INotifier, ONLINE, UNSTABLE, OFFLINE, UNKNOWN } from "./BaseMonitor";
import { checkFazenda }    from "./sources/FazendaSource";
import { checkWebmania }   from "./sources/WebmaniaSource";
import { checkDirectPing } from "./sources/DirectPingSource";
import { resolveConsensus, SRC_UNKNOWN } from "./types";

export class SefazMonitor extends BaseMonitor {
  private readonly docType:    string;
  private readonly components: readonly string[];

  constructor(notifier: INotifier, docType: string, components: readonly string[]) {
    super(notifier, `SEFAZ ${docType}`);
    this.docType    = docType;
    this.components = components;
  }

  async fetchStatus(): Promise<FetchResult> {
    // 1. Execução concorrente/paralela das 3 fontes para performance máxima
    const [pingDireto, fazenda, webmania] = await Promise.all([
      checkDirectPing(this.docType, this.components),
      checkFazenda   (this.docType, this.components),
      checkWebmania  (this.docType, this.components),
    ]);

    // Log detalhado de telemetria por fonte
    this.log.info(
      `[${this.docType}] ` +
      `PingTCP=${pingDireto.status.toUpperCase()} (${pingDireto.responseMs ?? "?"}ms) | ` +
      `Fazenda=${fazenda.status.toUpperCase()} | ` +
      `Webmania=${webmania.status.toUpperCase()}`
    );

    // 2. Resolução do Consenso Ponderado
    const sources = [pingDireto, fazenda, webmania];
    const { finalStatus, detail } = resolveConsensus(sources);

    // 3. Mapeamento para o enum interno do BaseMonitor
    const mapped =
      finalStatus === SRC_UNKNOWN ? UNKNOWN  :
      finalStatus === "offline"   ? OFFLINE  :
      finalStatus === "instável"  ? UNSTABLE :
      ONLINE;

    // 4. Média de tempo de resposta entre as fontes funcionais
    const responseTimes = sources
      .map((r) => r.responseMs)
      .filter((ms): ms is number => ms !== null);
    const avgMs = responseTimes.length > 0
      ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length)
      : null;

    return [mapped, avgMs, detail];
  }
}