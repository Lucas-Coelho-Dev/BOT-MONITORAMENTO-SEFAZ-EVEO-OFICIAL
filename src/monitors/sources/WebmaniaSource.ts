/**
 * monitors/sources/WebmaniaSource.ts — Fonte primária: API pública Webmania
 *
 * Endpoint primário : GET https://monitorsefaz.webmaniabr.com/v3/components.json
 * Endpoint fallback  : GET https://monitorsefaz.webmaniabr.com/v2/components.json
 *
 * Fluxo: tenta v3 primeiro. Se falhar ou retornar vazio, cai automaticamente na v2.
 * Mapeamento de status da API:
 *   OPERATIONAL         → online
 *   DEGRADEDPERFORMANCE → instável
 *   PARTIALOUTAGE       → instável
 *   UNDERMAINTENANCE    → instável
 *   MAJOROUTAGE         → offline
 */

import axios from "axios";
import { config } from "../../config";
import { getLogger } from "../../logger";
import {
  SourceResult,
  SRC_ONLINE, SRC_UNSTABLE, SRC_OFFLINE, SRC_UNKNOWN,
} from "../types";
import { axiosGetWithRetry, getRandomUserAgent } from "./utils";

const log = getLogger("Webmania");

const STATUS_MAP: Record<string, string> = {
  OPERATIONAL:          SRC_ONLINE,
  DEGRADEDPERFORMANCE:  SRC_UNSTABLE,
  PARTIALOUTAGE:        SRC_UNSTABLE,
  UNDERMAINTENANCE:     SRC_UNSTABLE,
  MAJOROUTAGE:          SRC_OFFLINE,
};

// Expansão de autorizadores regionais
const REGIONAL_LABELS: Record<string, Record<string, string>> = {
  "NFC-e": {
    SVRS: "SVRS (AC, AL, AP, BA, DF, ES, MA, PA, PB, PE, PI, RJ, RN, RO, RR, SE, TO)",
  },
  "NF-e": {
    SVRS: "SVRS (AC, AL, AP, CE, DF, ES, PA, PB, PI, RJ, RN, RO, RR, SC, SE, TO)",
    SVAN: "SVAN (MA)",
  },
};

interface ApiComponent {
  name:             string;
  status:           string;
  group?:           { name: string };
  activeIncidents?: { name: string }[];
}

export async function checkWebmania(
  docType:    string,
  components: readonly string[]
): Promise<SourceResult> {
  const start = Date.now();

  // Tenta v3 primeiro; se falhar ou vier sem dados, usa v2 como fallback
  const urlsToTry = [config.SEFAZ_API_URL, config.SEFAZ_API_URL_FALLBACK];

  for (const [idx, apiUrl] of urlsToTry.entries()) {
    const version = idx === 0 ? "v3" : "v2 (fallback)";
    try {
      const res = await axiosGetWithRetry<ApiComponent[]>(apiUrl, {
        timeout: config.TIMEOUT_MS,
        headers: { "User-Agent": getRandomUserAgent() },
      });
      const elapsed = Date.now() - start;

      if (res.status !== 200) {
        log.warn(`[${version}] HTTP ${res.status} — tentando próxima URL`);
        continue; // tenta próxima
      }

      const raw      = res.data;
      const allComps = Array.isArray(raw) ? raw : (raw as { components?: ApiComponent[] }).components ?? [];

      // Filtra por autorizador + tipo de documento
      const filtered = allComps.filter((c) =>
        components.includes(c.name) &&
        (c.group?.name ?? "").toLowerCase().includes(docType.toLowerCase())
      );

      if (filtered.length === 0) {
        log.warn(`[${version}] Nenhum componente para ${docType} — tentando próxima URL`);
        continue; // tenta próxima
      }

      const statuses = filtered.map((c) => STATUS_MAP[c.status?.toUpperCase()] ?? SRC_OFFLINE);
      const worst    = statuses.includes(SRC_OFFLINE)  ? SRC_OFFLINE
                     : statuses.includes(SRC_UNSTABLE) ? SRC_UNSTABLE
                     : SRC_ONLINE;

      const problematic = filtered.filter(
        (c) => (STATUS_MAP[c.status?.toUpperCase()] ?? SRC_OFFLINE) !== SRC_ONLINE
      );
      const incidents = filtered.flatMap((c) => (c.activeIncidents ?? []).map((i) => i.name));

      let detail: string;
      if (incidents.length > 0) {
        detail = "Incidente: " + incidents.slice(0, 2).join("; ");
      } else if (problematic.length > 0) {
        detail = "Afetados: " + problematic.slice(0, 3)
          .map((c) => REGIONAL_LABELS[docType]?.[c.name] ?? c.name)
          .join(", ");
      } else {
        detail = `${filtered.length} autorizador(es) OK`;
      }

      const finalStatus = incidents.length > 0 && worst === SRC_ONLINE ? SRC_UNSTABLE : worst;
      log.info(`[${docType}][${version}] ${filtered.length} componentes → ${finalStatus.toUpperCase()} | ${elapsed}ms`);
      return { sourceName: "Webmania", status: finalStatus, detail, responseMs: elapsed };

    } catch (err: any) {
      const elapsed = Date.now() - start;
      if (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT" || err.message?.includes("timeout")) {
        log.warn(`[${version}] Timeout`);
      } else {
        log.warn(`[${version}] Erro: ${err.message ?? err}`);
      }
      // continua para próxima URL (fallback)
    }
  }

  // Todas as URLs falharam
  const elapsed = Date.now() - start;
  log.warn("v3 e v2 inacessíveis");
  return { sourceName: "Webmania", status: SRC_UNKNOWN, detail: "v3 e v2 inacessíveis", responseMs: elapsed };
}