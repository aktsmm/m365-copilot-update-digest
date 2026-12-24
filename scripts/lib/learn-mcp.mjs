import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  documentFingerprint,
  documentUrl,
  enrichDocumentCache,
  isSupplementaryDocument,
  matchingRecord,
  normalizeDocuments,
  pendingDocumentEvents,
  urlKey,
} from "./related-documents.mjs";

const COMMON_WORDS = new Set([
  "microsoft", "copilot", "teams", "windows", "from", "with", "that",
  "this", "their", "users", "user", "console", "update", "directly",
  "the", "and", "for", "new", "app", "web", "are", "can", "now", "use", "how",
]);

function sourceDocumentKey(url) {
  return urlKey(url).replace(
    /^learn\.microsoft\.com\/microsoft-365\/copilot\/release-notes$/i,
    "learn.microsoft.com/copilot/improve/release-notes",
  );
}

export function featureTerms(event) {
  const feature = (event.titleEn || event.title).split(":").slice(-1)[0]
    .replace(/\[[^\]]*\]/g, "");
  const words = [...new Set(feature.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) || [])]
    .filter((word) => !COMMON_WORDS.has(word))
    .map((word) => word.length >= 7 ? word.replace(/(?:ing|ed|s)$/, "") : word.replace(/s$/, ""));
  if (/^work iq\s*:/i.test(event.titleEn || event.title)) words.push("work iq");
  return [...new Set(words)];
}

export function documentationProduct(event) {
  const title = event.titleEn || event.title;
  const prefix = title.includes(":") ? title.slice(0, title.indexOf(":")).trim() : "";
  if (/^Microsoft Copilot \((?:Microsoft )?(?:M365|365)\)$/i.test(prefix)) {
    return /:\s*Viva Engage\b/i.test(title) ? "Microsoft Viva Engage" : "Microsoft 365 Copilot";
  }
  return /^(Microsoft|Dynamics 365|Power Apps|Power Automate|Work IQ|Copilot Studio|Outlook|Word|Excel|PowerPoint|OneNote|SharePoint|Planner|Visio)\b/i.test(prefix)
    ? prefix : event.productArea || "";
}

export function subjectEntities(event) {
  const title = (event.titleEn || event.title).split(":").slice(-1)[0];
  const matches = title.match(/\b(?:[A-Z][A-Za-z0-9-]*\s+){1,4}(?:[Cc]onnector|[Aa]gent|[Dd]ashboard|[Ss]canner|[Ww]eb [Pp]art)\b/g) || [];
  return matches.map((entity) => entity.replace(/^(?:Add|Use|Create|Configure|New|Enable|Manage|Connect|Improve|Integrate)\s+/, ""));
}

export function matchesProduct(event, document) {
  const product = documentationProduct(event);
  const path = new URL(document.url).pathname.replace(/^\/[a-z]{2}-[a-z]{2}(?=\/)/i, "");
  const allowed = /purview/i.test(product) ? /^\/purview\//
    : /copilot studio/i.test(product) ? /^\/microsoft-copilot-studio\//
    : /viva engage/i.test(product) ? /^\/viva\/engage\//
    : /microsoft 365 copilot/i.test(product) ? /^\/(?:microsoft-365(?:-[a-z]+)?|microsoftsearch|copilot)\//
    : /microsoft teams/i.test(product) ? /^\/microsoftteams\//
    : /power apps/i.test(product) ? /^\/(?:power-apps|power-platform|microsoft-365(?:-copilot)?|microsoft-copilot-studio)\//
    : /^visio$/i.test(product) ? /^\/(?:office|microsoft-365(?:-apps)?|visio)\//
    : null;
  if (allowed && !allowed.test(path)) return false;
  const title = event.titleEn || event.title;
  if (/teams rooms/i.test(title) && !/teams rooms/i.test(document.title || "")) return false;
  if (/teams rooms.*windows/i.test(title) &&
    /android/i.test(document.title || "") && !/windows/i.test(document.title || "")) return false;
  const context = `${document.title || ""}\n${document.content || ""}`.toLowerCase().replace(/[-\u2010-\u2015]/g, " ");
  if (/^(Word|Excel|PowerPoint|Outlook|OneNote|SharePoint|Planner|Visio)$/i.test(product) &&
    !new RegExp(`\\b${product}\\b`, "i").test(context)) return false;
  if (/\bcopilot chat\b/i.test(title) && !/\bcopilot chat\b/i.test(context)) return false;
  for (const entity of subjectEntities(event)) {
    const phrase = entity.toLowerCase().replace(/[-\u2010-\u2015]/g, " ");
    const pattern = phrase.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+(?:[a-z0-9]+\\s+){0,2}");
    if (!new RegExp(`\\b${pattern}\\b`, "i").test(context) &&
      !(phrase === "rights management connector" && context.includes("rms connector"))) return false;
  }
  const vendor = path.match(/\/connectors\/([^/]+)-deployment/i)?.[1];
  if (/connectors/i.test(title) && vendor) {
    const sourceContext = `${title} ${event.summaryEn || event.summary || ""}`.toLowerCase();
    if (!vendor.split("-").filter((word) => word !== "microsoft")
      .every((word) => sourceContext.includes(word))) return false;
  }
  return true;
}

/** Roadmap の ID（例: 573349）。イベントの URL（?id=...）から取る。 */
export function roadmapId(event) {
  for (const value of [event.publicationUrl, event.url]) {
    const id = String(value || "").match(/[?&]id=(\d{4,})\b/)?.[1];
    if (id) return id;
  }
  return "";
}

/** Learn の「What's new」「リリース プラン」のように、機能を Roadmap ID 付きの表で一覧しているページか。 */
export function listsRoadmapId(text, id) {
  return Boolean(id) && new RegExp(`roadmap\\?id=${id}\\b`, "i").test(String(text || ""));
}

/**
 * 製品名・タイトル・要約で検索しても、リリース ノート形式のページ（Business Central の update 29.0 など）は
 * 機能語の一致率が低くて落ちる。そこで機能名と Roadmap ID だけで検索し、ページがその ID を一覧していれば採用する。
 * 検索クエリは 2 通り試す。(1) ID を主役にしたクエリ（機能名が長いと、話題の近いトレーニング資料が上位を占めて
 * リリース ノートが出ないため）、(2) 機能名＋ID。検索（search）と本文取得（fetchArticle）は差し替えられる（テスト用）。
 */
export async function findByRoadmapId(event, { search, fetchArticle, maxFetches = 2 }) {
  const id = roadmapId(event);
  if (!id) return [];
  const title = event.titleEn || event.title;
  const feature = title.includes(":") ? title.slice(title.indexOf(":") + 1).trim() : title;
  const queries = [`Roadmap ID ${id} what's new release ${documentationProduct(event)}`.trim(), `${feature} ${id}`];
  const source = new Set([event.url, event.publicationUrl].filter(Boolean).map(sourceDocumentKey));
  const checked = new Set();
  let fetches = 0;
  const adopt = (result, url) => [{
    title: result.title,
    sourceTitle: result.title,
    url,
    provenance: "mcp",
    evidenceUrl: event.publicationUrl || event.url,
    evidence: `Microsoft Learn の「${result.title}」の機能一覧に、この更新の Roadmap ID（${id}）が掲載されていることを MCP の検索・本文取得で確認`,
  }];
  for (const query of queries) {
    const eligible = [];
    for (const result of await search(query)) {
      const url = documentUrl(result.contentUrl);
      if (!url || new URL(url).hostname !== "learn.microsoft.com" ||
        isSupplementaryDocument({ ...result, url }) ||
        source.has(sourceDocumentKey(url)) || !matchesProduct(event, { ...result, url })) {
        continue;
      }
      eligible.push({ result, url });
    }
    // 検索は同じページを断片（チャンク）ごとに返す。先頭の断片に無くても、後ろの断片に ID があれば採用する
    const hit = eligible.find(({ result }) => listsRoadmapId(result.content, id));
    if (hit) return adopt(hit.result, hit.url);
    // どの断片にも無いときは、ページごとに 1 回だけ本文全体を確認する（上限つき）
    for (const { result, url } of eligible) {
      const key = urlKey(url);
      if (checked.has(key) || fetches >= maxFetches) continue;
      checked.add(key);
      fetches += 1;
      if (listsRoadmapId(await fetchArticle(url), id)) return adopt(result, url);
    }
  }
  return [];
}

const plainTitle = (value) => String(value || "").toLowerCase().replace(/[*_`"'\u2018\u2019\u201c\u201d()[\]]/g, " ").replace(/\s+/g, " ").trim();

/** タイトルの「製品名:」より後ろ（機能名）。末尾の [Windows, Mac] のような提供先の注記は除く。 */
export function featureTitle(event) {
  const title = event.titleEn || event.title || "";
  const feature = title.includes(":") ? title.slice(title.indexOf(":") + 1) : title;
  return feature.replace(/\s*\[[^\]]*\]\s*$/, "").trim();
}

/**
 * 機能名がそのまま書かれた Learn のページ（Microsoft 365 Copilot の release notes など）を採用する。
 * 製品別のパス制限は外すので、誤採用を避けるため、機能名が長く具体的な（25 文字以上・4 語以上）ときだけ使う。
 */
export async function findByExactTitle(event, { search }) {
  const title = featureTitle(event);
  if (title.length < 25 || title.split(/\s+/).filter(Boolean).length < 4) return [];
  const needle = plainTitle(title);
  const source = new Set([event.url, event.publicationUrl].filter(Boolean).map(sourceDocumentKey));
  // 同じページの断片が複数返るので、先頭の断片に機能名が無くても後ろの断片を見る
  for (const result of await search(`"${title}"`)) {
    const url = documentUrl(result.contentUrl);
    if (!url || new URL(url).hostname !== "learn.microsoft.com" ||
      isSupplementaryDocument({ ...result, url }) || source.has(sourceDocumentKey(url))) {
      continue;
    }
    if (plainTitle(result.content).includes(needle)) {
      return [{
        title: result.title,
        sourceTitle: result.title,
        url,
        provenance: "mcp",
        evidenceUrl: event.publicationUrl || event.url,
        evidence: `Microsoft Learn の「${result.title}」に、この更新と同じ機能名「${title}」の記載があることを MCP の検索で確認`,
      }];
    }
  }
  return [];
}

export function matchesFeature(terms, text, { rejectUnsupported = true } = {}) {
  const normalized = text.toLowerCase();
  return terms.length >= 2 &&
    terms.filter((term) => normalized.includes(term)).length >= Math.max(2, Math.ceil(terms.length * 0.7)) &&
    (!rejectUnsupported || !/(?:isn't|is not|not currently) supported|cannot edit|can't edit/i.test(normalized));
}

function resultText(result) {
  if (result.isError) {
    throw new Error(`Learn MCP tool failed: ${JSON.stringify(result.content)}`);
  }
  const text = (result.content || []).filter((block) => block.type === "text")
    .map((block) => block.text).join("\n");
  if (!text.trim()) {
    throw new Error("Learn MCP returned no text content");
  }
  return text;
}

export async function createLearnLookup() {
  const client = new Client({ name: "m365-copilot-update-digest", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL("https://learn.microsoft.com/api/mcp"), {
    fetch: (url, init = {}) => fetch(url, {
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(init.signal ? [init.signal] : [])]),
    }),
  });
  try {
    await client.connect(transport);
    const catalog = await client.listTools();
    for (const name of ["microsoft_docs_search", "microsoft_docs_fetch"]) {
      if (!catalog.tools.some((tool) => tool.name === name)) {
        throw new Error(`Learn MCP does not advertise ${name}`);
      }
    }
    const articles = new Map();
    return {
      async findDocuments(event) {
        const terms = featureTerms(event);
        const search = await client.callTool({
          name: "microsoft_docs_search",
          arguments: { query: `${documentationProduct(event)} ${event.titleEn || event.title}\n${(event.summaryEn || event.summary || "").slice(0, 320)}` },
        });
        const payload = JSON.parse(resultText(search));
        if (!Array.isArray(payload.results)) {
          throw new Error("Learn MCP search response has no results array");
        }
        const candidates = [];
        const seen = new Set([event.url, event.publicationUrl].filter(Boolean).map(sourceDocumentKey));
        for (const result of payload.results) {
          const url = documentUrl(result.contentUrl);
          if (!url || new URL(url).hostname !== "learn.microsoft.com" ||
            isSupplementaryDocument({ ...result, url }) ||
            seen.has(sourceDocumentKey(url)) || !matchesProduct(event, { ...result, url }) ||
            !matchesFeature(terms, result.content || "")) {
            continue;
          }
          seen.add(sourceDocumentKey(url));
          candidates.push({ ...result, url });
        }
        const titleScore = (candidate) => terms.filter((term) =>
          `${candidate.title} ${candidate.url.split("#")[1] || ""}`.toLowerCase().replace(/-/g, " ").includes(term)).length;
        candidates.sort((left, right) => titleScore(right) - titleScore(left));
        const documents = [];
        for (const candidate of candidates.slice(0, 3)) {
          const key = urlKey(candidate.url);
          if (!articles.has(key)) {
            articles.set(key, resultText(await client.callTool({
              name: "microsoft_docs_fetch", arguments: { url: candidate.url },
            })));
            if (articles.size > 100) articles.delete(articles.keys().next().value);
          }
          const body = articles.get(key);
          // Search chunks are feature-scoped; unrelated limitations elsewhere in
          // the complete article must not veto an otherwise relevant reference.
          if (matchesFeature(terms, body, { rejectUnsupported: false })) {
            documents.push({
              title: candidate.title,
              sourceTitle: candidate.title,
              url: candidate.url,
              provenance: "mcp",
              evidenceUrl: event.publicationUrl || event.url,
              evidence: `Microsoft Learn MCP の検索・本文取得で更新の機能語を照合: ${terms.join(", ")}`,
            });
            break;
          }
        }
        if (!documents.length) {
          const tools = {
            search: async (query) => {
              const found = JSON.parse(resultText(await client.callTool({ name: "microsoft_docs_search", arguments: { query } })));
              if (!Array.isArray(found.results)) throw new Error("Learn MCP search response has no results array");
              return found.results;
            },
            fetchArticle: async (url) => {
              const key = urlKey(url);
              if (!articles.has(key)) {
                articles.set(key, resultText(await client.callTool({ name: "microsoft_docs_fetch", arguments: { url } })));
              }
              return articles.get(key);
            },
          };
          // 製品・タイトル・要約の検索で見つからなかった更新は、リリース ノート形式のページを 2 つの確実な手がかりで探す
          const byId = await findByRoadmapId(event, tools);
          return byId.length ? byId : findByExactTitle(event, tools);
        }
        return documents;
      },
      close: () => client.close(),
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function enrichLearnDocuments(events, cache, {
  limit = 6,
  now = new Date().toISOString(),
  findDocuments,
  fetchPage,
  onWarning = (message) => console.warn(message),
} = {}) {
  const candidates = pendingDocumentEvents(events, cache, limit, now);
  if (!candidates.length) {
    return { processed: 0, verified: 0, errors: 0 };
  }
  let lookup;
  let connectionError;
  if (!findDocuments) {
    try {
      lookup = await createLearnLookup();
      findDocuments = lookup.findDocuments;
    } catch (error) {
      connectionError = error;
    }
  }
  const outcome = { processed: 0, verified: 0, errors: 0 };
  try {
    for (const candidate of candidates) {
      const event = events.find((entry) => entry.id === candidate.id);
      const previous = matchingRecord(event, cache);
      outcome.processed += 1;
      try {
        if (connectionError) {
          throw connectionError;
        }
        const found = normalizeDocuments(await findDocuments(event), event.url);
        const verified = {};
        if (found.length) {
          await enrichDocumentCache([event], verified, {
            candidates: new Map([[event.id, found]]), limit: 1,
            now, fetchPage, onWarning,
          });
        }
        const documents = normalizeDocuments([
          ...(verified[event.id]?.documents || []), ...(previous?.documents || []),
        ], event.url);
        const primary = documents.some((document) =>
          document.provenance === "mcp" && !isSupplementaryDocument(document));
        const error = verified[event.id]?.error || (!documents.length ? previous?.error : undefined);
        // 見つからない更新を毎週調べ直すと、調査待ちが処理数を上回って減らない。続けて未発見なら間隔を 7→30→90 日に延ばす
        const notFoundStreak = !primary && !error
          ? (previous?.mcpStatus === "not-found" ? (previous.notFoundStreak ?? 1) + 1 : 1)
          : 0;
        const retryDays = error ? 1 : [7, 30, 90][Math.min(notFoundStreak, 3) - 1];
        cache[event.id] = {
          inputFingerprint: documentFingerprint(event),
          status: documents.length ? "verified" : error ? "error" : "not-found",
          checkedAt: now,
          localePreference: "ja-jp",
          documents,
          mcpStatus: primary ? "verified" : error ? "error" : "not-found",
          ...(!primary ? {
            mcpRetryAfter: new Date(Date.parse(now) + retryDays * 86_400_000).toISOString(),
          } : {}),
          ...(notFoundStreak ? { notFoundStreak } : {}),
          ...(error ? { error } : {}),
        };
        if (primary) outcome.verified += 1;
        if (error) outcome.errors += 1;
      } catch (error) {
        const documents = normalizeDocuments(previous?.documents || [], event.url);
        cache[event.id] = {
          inputFingerprint: documentFingerprint(event),
          status: documents.length ? "verified" : "error",
          checkedAt: now, documents, mcpStatus: "error",
          mcpRetryAfter: new Date(Date.parse(now) + 86_400_000).toISOString(),
          error: `Learn MCP: ${error.message}`,
        };
        onWarning(`Related documents for ${event.id}: ${cache[event.id].error}`);
        outcome.errors += 1;
      }
    }
  } finally {
    await lookup?.close();
  }
  return outcome;
}
