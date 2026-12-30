import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { enrichLearnDocuments } from "./lib/learn-mcp.mjs";
import { summarizeCoverage, coverageStatusKey } from "./lib/coverage.mjs";
import { MrcClient, getM365Roadmap, listM365Roadmaps } from "./lib/mrc.mjs";

import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import { translate } from "@vitalets/google-translate-api";
import {
  enrichDocumentCache,
  extractDocumentLinks,
  validateDocumentCache,
  withRelatedDocuments,
  withPublicationSource,
} from "./lib/related-documents.mjs";

import {
  buildDailyMarkdown,
  buildEventId,
  dedupeEvents,
  detectAudienceTags,
  detectReleaseStage,
  excerptText,
  importanceReason,
  importanceScore,
  normalizeWhitespace,
  safeDate,
  slugify,
  toDateOnly,
} from "./lib/reporting.mjs";

const workspaceRoot = process.cwd();
const sourcesFile = path.join(workspaceRoot, "config", "sources.json");
const summaryCacheFile = path.join(
  workspaceRoot,
  "config",
  "summary-ja-cache.json",
);
const eventsDir = path.join(workspaceRoot, "data", "events");
const summariesDir = path.join(workspaceRoot, "summaries", "daily");
const stateFile = path.join(workspaceRoot, "data", "state.json");
const runSummaryFile = path.join(workspaceRoot, "data", "run-summary.json");
const relatedDocumentsFile = path.join(workspaceRoot, "config", "related-documents.json");
const TRANSLATION_MARKER_PREFIX = "[[[M365_DIGEST_ITEM_";
const TITLE_TRANSLATION_MARKER_PREFIX = "[[[M365_DIGEST_TITLE_";
const MAX_TRANSLATION_BATCH_CHARS = 3600;
const MAX_TRANSLATION_BATCH_ITEMS = 12;
const MAX_TITLE_TRANSLATION_BATCH_CHARS = 2200;
const MAX_TITLE_TRANSLATION_BATCH_ITEMS = 28;
const MAX_TRANSLATED_SUMMARIES_PER_RUN = 360;
const MAX_TRANSLATED_TITLES_PER_RUN = 240;
const JAPANESE_TITLE_PREFIX_PATTERN =
  /^(?:Microsoft Copilot \(Microsoft 365\)|Microsoft Copilot Studio|Microsoft Copilot|Microsoft Viva|Microsoft Purview|Microsoft 365 Admin Center|Microsoft Teams|Microsoft Edge|Microsoft 365 app|Outlook|OneDrive|OneNote|SharePoint|PowerPoint|Word|Excel|Planner)\s*[:：]\s*/i;
const RETIREMENT_SIGNAL_PATTERN =
  /retire|retirement|deprecat|end of support|no longer (?:available|supported)|will be removed/i;
const COPILOT_CHAT_OPEN_OFFICE_FILES_PATTERN =
  /open word, excel, and powerpoint files in copilot chat/i;
const COPILOT_IPHONE_PREVIEW_CHAT_PATTERN =
  /preview and chat with microsoft word, excel, and powerpoint files/i;
const COPILOT_CHAT_CENTERED_CREATE_PATTERN =
  /copilot chat-centered experience for creating\s+new documents/i;
const TOKYO_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseTagValue: false,
  trimValues: true,
  processEntities: false,
  htmlEntities: false,
});

async function readJson(filePath, fallbackValue) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    if (!raw.trim()) {
      return fallbackValue;
    }

    return JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") {
      return fallbackValue;
    }

    throw error;
  }
}

async function writeJson(filePath, value) {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  const current = await fs.readFile(filePath, "utf8").catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (current === next) {
    return;
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, next, "utf8");
}

async function writeTextFile(filePath, content) {
  const current = await fs.readFile(filePath, "utf8").catch((error) => {
    if (error.code === "ENOENT") {
      return null;
    }

    throw error;
  });

  if (current === content) {
    return;
  }

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

function tokyoDateOnly(value) {
  const date = safeDate(value);
  const parts = TOKYO_DATE_FORMATTER.formatToParts(date).reduce(
    (accumulator, part) => {
      if (part.type !== "literal") {
        accumulator[part.type] = part.value;
      }
      return accumulator;
    },
    {},
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shiftDateOnly(dateOnly, days) {
  const date = new Date(`${dateOnly}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function stablePublishedAt(value, fallbackValue) {
  const dateKey = tokyoDateOnly(value || fallbackValue);
  return `${dateKey}T12:00:00.000Z`;
}

function stableDailyHeartbeat(existingValue, fallbackValue) {
  if (!existingValue) {
    return fallbackValue;
  }

  return tokyoDateOnly(existingValue) === tokyoDateOnly(fallbackValue)
    ? existingValue
    : fallbackValue;
}

async function removeStaleGeneratedFiles(directoryPath, extension, validKeys) {
  const entries = await fs
    .readdir(directoryPath, { withFileTypes: true })
    .catch((error) => {
      if (error.code === "ENOENT") {
        return [];
      }

      throw error;
    });

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) {
      continue;
    }

    const key = entry.name.slice(0, -extension.length);
    if (!validKeys.has(key)) {
      await fs.unlink(path.join(directoryPath, entry.name));
    }
  }
}

async function fetchText(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "m365-copilot-update-digest/0.1",
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${url}: ${response.status} ${response.statusText}`,
      );
    }

    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

async function readExistingEvents() {
  const entries = await fs
    .readdir(eventsDir, { withFileTypes: true })
    .catch((error) => {
      if (error.code === "ENOENT") {
        return [];
      }

      throw error;
    });

  const existing = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }

    const log = await readJson(path.join(eventsDir, entry.name), null);
    for (const event of log?.events ?? []) {
      existing.push(event);
    }
  }

  return existing;
}

function toArray(value) {
  if (!value) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}

function decodeHtmlEntities(text) {
  let decoded = String(text ?? "");
  for (let index = 0; index < 3; index += 1) {
    const next = decoded
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/&nbsp;|&#160;/gi, " ");
    if (next === decoded) {
      break;
    }

    decoded = next;
  }

  return decoded;
}

function stripHtmlText(html) {
  const $ = cheerio.load(decodeHtmlEntities(html));
  return normalizeWhitespace($.text());
}

function readXmlText(value) {
  if (value == null) {
    return "";
  }

  if (typeof value === "string") {
    return value;
  }

  if (typeof value === "object") {
    return value["#text"] ?? value.__cdata ?? "";
  }

  return String(value);
}

function matchesKeywords(source, entry) {
  const includes = source.includeKeywords ?? [];
  const excludes = source.excludeKeywords ?? [];
  const haystack = [entry.title, entry.summary, ...(entry.categories || [])]
    .join("\n")
    .toLowerCase();

  if (
    includes.length > 0 &&
    !includes.some((keyword) =>
      haystack.includes(String(keyword).toLowerCase()),
    )
  ) {
    return false;
  }

  if (
    excludes.some((keyword) => haystack.includes(String(keyword).toLowerCase()))
  ) {
    return false;
  }

  return true;
}

function isLikelyJapanese(value) {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(String(value ?? ""));
}

function isMojibakeJapanese(value) {
  const text = String(value ?? "");
  if (!text) {
    return false;
  }

  const mojibakeMarkers = text.match(
    /[縺繧繝荳譁螳蜿邱蛹鬆髫謗雎莨蟆譛蠑陦邂]/g,
  );
  const markerCount = mojibakeMarkers?.length ?? 0;
  return (
    /縺[\uFF61-\uFF9F・]|繧[\uFF61-\uFF9F・]|繝[\uFF61-\uFF9F・]/.test(text) ||
    markerCount >= Math.max(4, Math.floor(text.length * 0.08))
  );
}

function isUsableJapanese(value) {
  return isLikelyJapanese(value) && !isMojibakeJapanese(value);
}

function fixupJapaneseText(text) {
  return String(text ?? "")
    .replace(/(?:GA|Preview)\s*(?:date|日付|日):\s*[^.\n]+/gi, "")
    .replace(/プレビュー\s*日付?\s*[:：]\s*[^。\n]+/g, "")
    .replace(/Data Security Posture Agent/g, "データ セキュリティ体制エージェント")
    .replace(/Microsoft Dataverse/g, "Dataverse")
    .replace(/Agent Readiness/g, "エージェント準備状況")
    .replace(/Google の仕事検索バナー/g, "Google 向け Work Search バナー")
    .replace(/副操縦士/g, "Copilot")
    .replace(/コパイロット/g, "Copilot")
    .replace(/Queues app/g, "キュー アプリ")
    .replace(/Queues アプリ/g, "キュー アプリ")
    .replace(/([はがをにでと])\s+Notebook\s+([にはをでと])/g, "$1ノートブック$2")
    .replace(/\bNotebook\b\s+([にはをでと])/g, "ノートブック$1")
    .replace(/\bNotebook\b/g, "ノートブック")
    .replace(/を接地する/g, "をグラウンディングする")
    .replace(/丸薬/g, "ピル")
    .replace(/Copilot Notebooks\s+での/g, "Copilot ノートブックでの")
    .replace(/Copilot Notebooks\s+を/g, "Copilot ノートブックを")
    .replace(/Copilot Notebooks/g, "Copilot ノートブック")
    .replace(/Agents in Notebooks\s+を/g, "Copilot ノートブックのエージェントを")
    .replace(/Agents in Notebooks/g, "Copilot ノートブックのエージェント")
    .replace(/OneNote Mobile\s+で/g, "OneNote モバイルで")
    .replace(/OneNote Mobile\s+の/g, "OneNote モバイルの")
    .replace(/OneNote Mobile/g, "OneNote モバイル")
    .replace(/([\u3040-\u30ff\u3400-\u9fff])Copilot/g, "$1 Copilot")
    .replace(/Copilot([\u3040-\u30ff\u3400-\u9fff])/g, "Copilot $1")
    .replace(/Analyst\s+で/g, "アナリストで")
    .replace(/Designer\s+で/g, "デザイナーで")
    .replace(/人体\s*モデル/g, "Anthropic モデル")
    .replace(/人間論は息子を説明します/g, "Anthropic は Claude Sonnet 5 を説明しています")
    .replace(/Agent Dashboard の 概要 と エージェント カテゴリ を刷新/g, "Agent Dashboard の概要とエージェント カテゴリを刷新")
    .replace(/新しい 概要 ページ/g, "新しい概要ページ")
    .replace(/([\u3040-\u30ff\u3400-\u9fff])Anthropic/g, "$1 Anthropic")
    .replace(/Anthropic([\u3040-\u30ff\u3400-\u9fff])/g, "Anthropic $1")
    .replace(/\b[a-zA-Z]\.{3}(?=[\s\u3000、。]|$)/g, "...")
    .replace(/\n.{1,8}\.{2,3}$/, "...");
}

function cleanupRoadmapTitle(title) {
  return normalizeWhitespace(
    decodeHtmlEntities(title)
      .replace(/\s*\n+\s*/g, " ")
      .replace(/\):\s*\):/g, "):")
      // Roadmap feed occasionally emits "Microsoft 356 Copilot"; normalize it.
      .replace(/microsoft 356 copilot/gi, "Microsoft 365 Copilot")
      // Remove duplicate consecutive bracket tags e.g. "[Copilot Search] [Copilot Search]".
      .replace(/(\[[^\]]+\])\s+\1/g, "$1"),
  );
}

function cleanupJapaneseTitle(title) {
  const normalized = normalizeWhitespace(title);
  if (!normalized) {
    return "";
  }

  const cleaned = normalized.replace(JAPANESE_TITLE_PREFIX_PATTERN, "");
  return cleaned;
}

function shouldIgnoreCachedJapaneseSummary(source, summaryJa) {
  const normalizedSummaryJa = String(summaryJa ?? "");
  const genericFallbackPattern =
    /の更新です。.+に関する内容で、.+(?:案内されています|進行中です|廃止や移行対応が案内されています|更新内容が案内されています)。/;
  const shortReferencePattern = /^.{3,60}に関する更新。$/;
  const embeddedEnglishSentencePattern =
    /\s[A-Z][a-zA-Z]+(?:\s+[a-zA-Z]+){4,}[.]/;
  return (
    !isLikelyJapanese(normalizedSummaryJa) ||
    isMojibakeJapanese(normalizedSummaryJa) ||
    genericFallbackPattern.test(normalizedSummaryJa) ||
    shortReferencePattern.test(normalizedSummaryJa) ||
    embeddedEnglishSentencePattern.test(normalizedSummaryJa) ||
    /副操縦士|コパイロット/.test(normalizedSummaryJa) ||
    /を接地する|丸薬/.test(normalizedSummaryJa) ||
    /顧客と同じ知識中心/.test(normalizedSummaryJa) ||
    /のユーザーの受信トレイ全体/.test(normalizedSummaryJa) ||
    (source.sourceFamily === "Tech Community" &&
      /公開ドキュメント由来の更新です。?$/.test(normalizedSummaryJa))
  );
}

function shouldPreservePastLocalization(event, nowIso) {
  const eventDate = tokyoDateOnly(
    event.publishedAt || event.capturedAt || nowIso,
  );
  const currentDate = tokyoDateOnly(nowIso);
  // Keep the previous day in the refresh window so late quality fixes can still update yesterday's digest.
  const refreshWindowStart = shiftDateOnly(currentDate, -1);
  return eventDate < refreshWindowStart;
}

// The machine translator returns a different wording on every call, so re-translating
// text that only differs by an excerpt cut would make the generated files oscillate forever.
export function isSameSourceText(left, right) {
  const strip = (value) =>
    normalizeWhitespace(value)
      .replace(/(?:\.{3}|…)$/, "")
      .trim();
  const a = strip(left);
  const b = strip(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  return shorter.length >= 40 && longer.includes(shorter);
}

// Compare events ignoring volatile fields (timestamps, translation outputs that differ
// between runs) and object key order: a newly added relatedDocuments key sits at the end
// on the first run and after url on the next one, which must not count as a change.
export function hasSameEventContent(left, right) {
  const canonical = (value) => {
    if (Array.isArray(value)) {
      return value.map(canonical);
    }
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, canonical(value[key])]),
      );
    }
    return value;
  };
  const stableKey = (evt) => {
    const { capturedAt, sourceLastSeen, titleJa, summaryJa, generatedAt, ...rest } = evt;
    return canonical(rest);
  };
  return JSON.stringify(left.map(stableKey)) === JSON.stringify(right.map(stableKey));
}

function findExistingEvent(event, existingById, existingByLogicalKey) {
  return (
    existingById.get(event.id) ??
    existingByLogicalKey.get(
      logicalEventKey({
        ...event,
        sourceId: event.sourceId || "",
        titleEn: event.titleEn || event.title,
        title: event.title || event.titleEn,
        url: event.url || "",
      }),
    )
  );
}

function updateSummaryCacheEntry(summaryCache, id, patch, nowIso) {
  const previous = summaryCache[id] ?? {};
  const changed =
    !summaryCache[id] ||
    !previous.updatedAt ||
    Object.entries(patch).some(([key, value]) => previous[key] !== value);

  if (!changed) {
    return;
  }

  summaryCache[id] = {
    ...previous,
    ...patch,
    updatedAt: nowIso,
  };
}

function stageDescription(stage) {
  switch (stage) {
    case "GA":
      return "一般提供として案内されています";
    case "Launched":
      return "提供開始済みとして案内されています";
    case "In development":
      return "開発中として案内されています";
    case "Preview":
      return "プレビューとして案内されています";
    case "Rolling out":
      return "ロールアウトが進行中です";
    case "Retirement":
      return "廃止や移行対応が案内されています";
    default:
      return "更新内容が案内されています";
  }
}

function knownJapaneseRoadmapSummary(event) {
  const text =
    `${event.titleEn || event.title || ""}\n${event.summaryEn || event.summary || ""}`.toLowerCase();

  if (/^microsoft 365 admin center:\s*usage reports?\s*[–—-]\s*microsoft 365 copilot connectors\n/.test(text) &&
      /connector powered(?:\.\.\.|…)\s*$/.test(text)) {
    return "Microsoft 365 管理センターに Copilot コネクタの利用状況レポートが追加されます。組織は Microsoft 365 Copilot でのコネクタの詳細な利用状況や、コネクタ全体の活動状況を把握できます。";
  }

  if (/finops - agent value metrics/.test(text)) {
    return "Microsoft 365 管理センターのエージェント レジストリと詳細画面の新しいコスト タブで、AI の価値やタスク完了率を確認し、エージェントのコストと成果を比較できます。";
  }

  if (/learning agent personalization updates/.test(text)) {
    return "Learning Agent は Teams のチャット、メール、会議の文字起こしなどのメモリに基づき、ユーザーごとにホームページと学習体験をパーソナライズします。";
  }

  if (/^microsoft dataverse: create dataverse agent users with microsoft entra agent 's user account(?:\n|$)/.test(text)) {
    return "Microsoft Entra のエージェント ID を使って Dataverse のエージェント アプリケーション ユーザーを作成し、最小限の権限を持つセキュリティ ロールでデータにアクセスできます。";
  }

  if (/^dynamics 365 contact center: orchestrate conversation distribution with natural language playbooks(?:\n|$)/.test(text)) {
    return "Dynamics 365 Contact Center で自然言語のプレイブックを使い、会話の開始から解決まで状況の変化に応じて会話の配分を管理します。";
  }

  if (/sharepoint: prompt gallery in copilot/.test(text)) {
    return "SharePoint の Copilot に、サイト、ページ、リスト、ライブラリで使えるプロンプト ギャラリーを追加します。用意されたプロンプトを選び、必要に応じてカスタマイズできます。";
  }

  if (/microsoft copilot \(microsoft 365\): create and update crm records from sales agent/.test(text)) {
    return "営業担当者は Sales Agent の会話から離れることなく、自然言語で CRM レコードの作成、更新、削除ができます。";
  }

  if (/empower erp users with microsoft 365 copilot chat, combining erp and workplace intelligence for fast decisions/.test(text)) {
    return "Microsoft 365 Copilot Chat が Dynamics 365 Finance and Operations に組み込まれます。ユーザーは自然言語で質問し、ERP データの把握や操作に役立てることができます。";
  }

  if (/microsoft copilot \(microsoft 365\): ai in sharepoint\nai in sharepoint transforms how teams build solutions/.test(text)) {
    return "SharePoint の AI を使い、チームは自然言語で意図を伝えて、業務に合ったソリューションの構築、コンテンツの公開、情報の整理を進めることができます。";
  }

  if (/copilotforce - salesforce plugin launched in microsoft 365 copilot/.test(text)) {
    return "Salesforce in Microsoft Copilot（Copilotforce）がパブリック プレビューで利用可能になりました。対応する Microsoft Copilot のエクスペリエンスで、最新の Salesforce データを利用できます。";
  }

  if (/microsoft copilot studio: block the use of maker-provided credentials for authentication/.test(text)) {
    return "管理者は AI エージェントによる作成者の資格情報の使用をブロックし、機密システムやデータへの不正アクセスを防止できます。";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] graph api enhancements for better relevance\s*&\s*ux/.test(text)) {
    return "カスタム コネクタ用の Graph API で、アイコン、表示設定、接続メタデータ、プロパティの説明、セマンティック ラベルなどを設定し、関連性と UX を向上できます。";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\].*compliance sensitivity labels for custom connectors/.test(text)) {
    return "カスタム コネクタでコンプライアンス機密ラベルをサポートします。";
  }

  if (/microsoft edge: summarization, translation, and citation will soon be supported by microsoft copilot and microsoft 365 copilot chat in our menus/.test(text)) {
    return "ブラウザーで選択したコンテンツから開く Edge のメニューで、Microsoft Copilot と Microsoft 365 Copilot Chat による要約、翻訳、引用を利用できる予定でした。なお、この提供計画は中止されました。";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot chat\] agent mode in word enables conversational support to create, edit and refine document content from chat/.test(text)) {
    return "Microsoft 365 Copilot ライセンスのないユーザーも利用できます。チャットの編集モードで自然言語を使い、新規・既存の Word 文書を作成、編集、改良できます。必要に応じて Copilot が確認質問を行い、編集後に実施内容と推奨する次の手順をまとめます。";
  }

  if (/microsoft copilot \(microsoft 365\): copilot memory in researcher/.test(text)) {
    return "Researcher 内の Copilot メモリは、過去のやり取りから関連するコンテキストを引き出し、複雑なトピックの調査時に洞察の根拠付け、出力のパーソナライズ、繰り返し設定の削減に役立ちます。ただし、このロードマップ項目は現状に即していないとして、ロードマップから削除される予定です。";
  }

  if (/microsoft copilot \(microsoft m365\): delegated prompt publishing for organization prompts/.test(text)) {
    return "管理者は Copilot アプリのホーム画面に組織向けのカスタム プロンプトをアップロードし、その公開をユーザー、Azure AD セキュリティ グループ、配布グループに委任できます。";
  }

  if (/paper: how utilizing the microsoft copilot harness in copilot studio enabled complex task execution/.test(text)) {
    return "論文では、標準ハーネスは短い会話向けとし、複数ターンで大量のレコードを扱い、コード・ファイル・再試行を伴う業務タスクには、安全なコンテナー内で動く単一モデル中心のエージェント ループとコマンドライン／ファイル ツールを備えた Microsoft Copilot ハーネスを評価しています。効率的なキャッシュにより、タスクあたりのモデル呼び出しが2倍でも、コスト換算のトークン消費を15～21%削減し、評価通過率をモデルに応じて10.8～22.1ポイント高めたと報告しています。";
  }

  if (/users can create agents scoped on custom connector containers/.test(text)) {
    return "メーカーは、特定のコンテナーにあるカスタム コネクタ データを対象とするエージェントを作成できます。コンテナーは、カスタム コネクタの作成または更新時に定義します。注: このロードマップ項目は現状に即しておらず、ロードマップから削除される予定です。";
  }

  if (/user can create agents scoped on specific item\/ container using url/.test(text)) {
    return "メーカーはサードパーティの URL を指定してエージェントを作成できます。指定できるのは個別アイテムの URL またはコンテナーの URL（例: Azure DevOps のチケットやエリア パス）です。注: このロードマップ項目は現状に即しておらず、ロードマップから削除される予定です。";
  }

  if (/users can explore third-party content in copilot chat with deep citations and side-by-side previews/.test(text)) {
    return "Copilot Chat では、サードパーティ コンテンツを利用する際に、詳細な引用やインライン引用、並列プレビューを表示して内容を確認できます。注: このロードマップ項目は現状に即しておらず、ロードマップから削除される予定です。";
  }

  if (/admins can govern and manage federated copilot connectors in microsoft 365 admin center/.test(text)) {
    return "管理者は Microsoft 365 管理センターでフェデレーション Copilot コネクタのガバナンスと管理を行えます。";
  }

  if (/microsoft copilot studio: use mcp-compliant tools in agent workflows/.test(text)) {
    return "MCP をサポートし、独自のシステム、動的なナレッジ ソース、カスタム アクションをエージェント ワークフローに統合できます。ワークフローの信頼性を保ちながら拡張性を高め、エージェントやワークフロー間で連携を再利用しやすくし、統合の重複を減らします。";
  }

  if (/federated copilot connectors will support write, update and delete actions/.test(text)) {
    return "Federated Copilot コネクタは、サードパーティ サービスのデータをリアルタイムに読み取れるほか、Copilot Chat からコンテンツを作成・更新・削除できるようになります。";
  }

  if (/microsoft copilot studio: copilot studio cost controls in mac/.test(text)) {
    return "Microsoft Copilot Studio のコスト管理を Microsoft 365 管理センターに拡張します。管理者は、Power Platform 管理センターの既存機能を維持したまま、使用量ベースの AI ワークロードにおける Copilot クレジットの支出を一元管理できます。";
  }

  if (/ai citations analytics for documents and pages/.test(text)) {
    return "Copilot と AI エージェントによる SharePoint のドキュメント、ニュース、ページの利用状況を追跡できます。各ページやファイルが Copilot の応答で参照された頻度を確認でき、サイト コンテンツの引用状況も把握できます。";
  }

  if (/integrate the sales development agent with salesforce/.test(text)) {
    return "Sales Development Agent が Salesforce と連携し、既存の Salesforce CRM で利用できます。リードや見込み顧客レコードの管理、営業活動の記録に加え、リードの評価・対象外判定・担当者変更などのアクションを CRM に記録できます。";
  }

  if (/copilot in forms - us government clouds/.test(text)) {
    return "政府機関向けクラウドの Microsoft Forms で Copilot を利用でき、フォームの作成、編集、配布から結果分析まで支援します。Copilot による下書き作成や配布・モニタリングなどの機能が含まれます。";
  }

  if (
    /copilot chat can now better match search results from text that appears inside images embedded in word and powerpoint files/.test(
      text,
    )
  ) {
    return "Copilot Chat は、Word・PowerPoint ファイル内に埋め込まれた画像のテキストも検索結果の照合に活用します。スキャンした契約書や表・画像内の文字など、これまで見つけにくかった情報を検索しやすくなります。";
  }

  if (/are bigger agents better\? how to design agents that scale/.test(text)) {
    return "エージェントを作成する人なら誰もが経験する瞬間があります。エージェントが動くと、ツールをもう 1 つ追加します。さらにナレッジ ソースを追加し、先週発生した例外への対応や、エージェントに任せたい新しいユースケースに関する指示も追加します。個々の追加はそれぞれ単独では有用ですが...";
  }

  if (/now smarter with visuals.*embedded images/.test(text)) {
    return "Copilot Chat が Word、PowerPoint、PDF などのファイルに埋め込まれた画像を理解し、グラフ、図、スクリーンショットからも洞察を抽出できるようになります。画像を含む資料を根拠に、より豊富で正確な回答を生成できます。";
  }

  if (/agent sharing amongst makers/.test(text)) {
    return "Copilot Studio の新しい GHCP ハーネスで、作成者間でエージェントを共有できるようになります。自動割り当てのセキュリティ ロールにより、他の作成者へ閲覧者または編集者としてアクセスを付与できます。";
  }

  if (/ai-powered notes for in-person meetings with facilitator in teams rooms on android/.test(text)) {
    return "Teams Rooms on Android の対面会議で Facilitator をワンタップで招待し、会議のメモ、意思決定、アクション項目を AI で記録できます。生成したメモは会議室の前面ディスプレイに表示されます。";
  }

  if (/ai-powered notes for in-person meetings with facilitator in teams rooms on windows/.test(text)) {
    return "Teams Rooms on Windows の対面会議で Facilitator をワンタップで招待し、会議のメモ、意思決定、アクション項目を AI で記録できます。生成したメモは会議室の前面ディスプレイに表示されます。";
  }

  if (/proactive push notifications for the microsoft 365 copilot mobile app/.test(text)) {
    return "Microsoft 365 Copilot モバイル アプリが、「今日の概要」や「対応待ちの項目」などの一般的な生産性ワークフローについてプロアクティブにプッシュ通知を送信します。通知を開くと、対応する Copilot の回答を確認できます。";
  }

  if (/work with subcontractors without additional licenses/.test(text)) {
    return "Dynamics 365 Field Service で、追加ライセンスなしに下請け業者など外部サービス提供者との作業を管理できます。外部作業者ごとのライセンス費用やアクセス管理負荷を抑えながら、作業指示や共同作業を進められます。";
  }

  if (/microsoft copilot in field service mobile app/.test(text)) {
    return "Dynamics 365 Field Service モバイル アプリの Microsoft Copilot により、最前線の従業員がアプリ内で自然言語の質問を行い、Field Service データと組織の状況に基づく回答を受け取れます。";
  }

  if (/dspm-copilot readiness and data explorer/.test(text)) {
    return "Microsoft Purview Data Security Posture Management (DSPM) に、Microsoft Copilot の準備状況とデータ エクスプローラー機能を追加します。データ セキュリティ チームが組織のデータ セキュリティ体制を把握し、リスク評価や調査を進めやすくなります。";
  }

  if (/intelliframe people labels in teams rooms on windows/.test(text)) {
    return "Teams Rooms on Windows の IntelliFrame で、会議室内の参加者を識別する人物ラベルと連絡先カードを表示できます。インテリジェント カメラやクラウド上の音声・顔プロファイルを使い、リモート参加者が会話を追いやすくなります。";
  }

  if (/multimodal capture in copilot notebooks \(windows\)/.test(text)) {
    return "Windows の Capture から、会議や日常業務の音声、画像、メモを Copilot ノートブックに取り込めます。Copilot が重要な洞察、意思決定、アクション アイテムを含む構造化ノートへ変換します。";
  }

  if (/power platform governance and administration: maker guidelines/.test(text)) {
    return "Maker ガイドライン機能により、組織は作業の流れの中で Copilot Studio の作成者にガイダンスを直接共有できます。管理者は環境で承認されているツール、モデル、コネクタ、チャネルを説明し、作成者を適切なポリシー、申請プロセス、サポート窓口へ案内できます。";
  }

  if (/ground microsoft 365 copilot chat in edge for business in your open onedrive and sharepoint documents/.test(text)) {
    return "Edge for Business の Copilot Chat で、開いている OneDrive や SharePoint のクラウド ドキュメントに基づいた関連性の高い回答と分析情報を得られます。";
  }

  if (/copilot chat in outlook expands to reason over inbox, calendar, and enterprise data/.test(text)) {
    return "Outlook の Copilot Chat が、受信トレイ、予定表、その他のエンタープライズ データを横断した推論に対応します。Microsoft 365 Copilot ライセンスがない Copilot Chat ユーザーも対象です。";
  }

  if (/newly created declarative agents now understand referenced scanned pdfs/.test(text)) {
    return "新規作成した宣言型エージェントが、SharePoint で参照するスキャン済み PDF や画像ベースのドキュメントを根拠として、信頼性の高い回答を生成できるようになります。これまでエージェント シナリオで扱いにくかった主要なエンタープライズ コンテンツを活用できます。";
  }

  if (/power bi reports as references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで Power BI レポートを参照として追加できるようになります。レポート データをファイルと共に取り込み、組織データに基づくより関連性の高い要約、プレゼンテーション、ブリーフの生成に活用できます。";
  }

  if (/planner: available in outlook/.test(text)) {
    return "Outlook の Planner で、受信トレイからタスクやプラン、新しい Planner エージェントを直接管理できます。";
  }

  if (/work iq apis - endpoints: declarative agent access/.test(text)) {
    return "Work IQ API エンドポイントを通じて、ファーストパーティおよびテナント定義の宣言型エージェントにプログラムからアクセスできます。";
  }

  if (/updated ui for copilot chat entry point in word, excel and powerpoint apps/.test(text)) {
    return "Word、Excel、PowerPoint で Copilot Chat のエントリ ポイントをリボンからキャンバスへ移動し、ファイルのコンテキスト内で見つけやすくします。";
  }

  if (/improvements to agent evaluations experience/.test(text)) {
    return "Copilot Studio のエージェント評価に、詳細な説明、推論トレース、引用元、実行比較、大規模データセット、カスタマイズ可能なテスト生成を追加します。";
  }

  if (/save ai-generated filters in planner agent chat/.test(text)) {
    return "Planner Agent が生成した AI フィルターを保存し、今後の計画で再利用できます。";
  }

  if (/attach and reference an image.*agent mode/.test(text)) {
    return "PowerPoint の Agent Mode でプレゼンテーションを作成するときに、画像を添付して参照できます。";
  }

  if (/agents usage report/.test(text)) {
    return "Microsoft 365 管理センターで、Microsoft Copilot と Copilot Chat のエージェント使用状況を確認できる新しいレポートを提供。ライセンス有無別のアクティブ ユーザー数、アクティブなエージェント数、ユーザーの内訳を確認できます。";
  }

  if (/teams meetings in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで Teams 会議をナレッジ ソースとして参照可能に。トランスクリプト、メモ、チャット、共有コンテンツを基に、会議の議論や決定事項に沿った Copilot の応答を得られます。";
  }

  if (/csv and tsv references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで CSV・TSV ファイルをナレッジ ソースとして参照可能に。構造化されたリストや表をプロジェクトに取り込み、より関連性の高いプレゼンテーション、レポート、概要を作成できます。";
  }

  if (/jpg and png references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで JPG・PNG ファイルをナレッジ ソースとして参照可能に。画像内のテキスト、グラフ、図などをコンテキストとして活用し、より関連性の高い出力を生成できます。";
  }

  if (/new copilot notebooks design.*(?:dod|gcc)/.test(text)) {
    return "DoD、GCC、GCC High 向け Microsoft 365 Copilot アプリで Copilot ノートブックの新デザインを提供。関連するチャット、作成物、参照を永続的な AI ワークスペースに整理し、蓄積したコンテキストをセッションをまたいで活用できます。";
  }

  if (/get actionable suggestions from copilot in your copilot page/.test(text)) {
    return "Copilot Pages の [ショートカット] メニューから [編集の提案] を選ぶと、Copilot がページ内容を分析し、文章の明瞭さや品質を改善するための具体的な提案を表示します。提案はページに直接適用できます。";
  }

  if (/sharepoint: html pages/.test(text)) {
    return "SharePoint で Copilot を使って HTML ページを作成したり、外部で作成した HTML をアップロードしたりできます。ページ ライブラリに保存後、SharePoint ページとして表示、編集、共有でき、既存の ASPX ページと並べて表現の幅を広げられます。";
  }

  if (/microsoft edge: separate copilot conversations across browser tabs/.test(text)) {
    return "Edge の Copilot でブラウザーのタブごとに会話を分け、複数の会話を同時に開けるようになります。タブを切り替えると、そのタブに関連付けられた会話が表示されます。既存のタブや Copilot の会話から開いたタブでは、その会話が引き継がれます。";
  }

  if (/add agents and skills from the plus menu/.test(text)) {
    return "Copilot のプラス (+) メニューから [作業内容の追加] を選び、[エージェントとスキル] タブで専用タスク向けのエージェントやスキルをプロンプトに追加できます。/ や @ の入力でも呼び出せます。";
  }

  if (/writing blocks in m365 copilot/.test(text)) {
    return "Microsoft Copilot で Writing Blocks を利用できるようになります。チャットを使いながら、下書き、メモ、メールなどをインラインで編集し、編集と反復を容易にします。";
  }

  if (/credential scanning in data security posture agent/.test(text)) {
    return "データ セキュリティ ポスチャ エージェントを、新しい資格情報スキャン機能で強化します。対象範囲内の場所にある露出した資格情報やデータ セキュリティ上のリスクを検出できます。エージェントにスキャン タスクを割り当て、進行状況を追跡し、優先度の高い検出結果に対応できます。選択したデータの場所がスキャン対象です。";
  }

  if (/enable semantic data understanding for agentic use/.test(text)) {
    return "AI エージェントや Copilot が、スキーマだけでなく業務データの意味も理解し、手動設定を減らして正確に回答できるようになります。Dataverse のビュー、フォーム、メタデータからセマンティックな知識を自動で抽出します。";
  }

  if (/manage intraday operations with ai agent/.test(text)) {
    return "Intraday Agent は日中業務の運用を支援する自律型 AI エージェントです。キュー量をリアルタイムで監視し、実績が予測需要から大きく乖離した場合に異常を検知します。";
  }

  if (/envision and design ai agents in business central/.test(text)) {
    return "Business Central の AI エージェントは、反復作業を自動化し、業務プロセスの高度化と効率化を支援します。エージェントはコンテキストを理解して構造化データを扱い、ユーザーと連携しながら業務をエンドツーエンドで完了する専門アシスタントとして機能します。";
  }

  if (/microsoft copilot \(microsoft 365\): powerpoint agent/.test(text)) {
    return "PowerPoint Agent は、ストーリー性と視覚的な構成に優れたプレゼンテーションの作成を支援します。調査、書式設定、レイアウトを効率化でき、複数ターンのチャットで内容を調整したり、PowerPoint で開いて編集・共同作業したりできます。経営層向けのブリーフ作成にも適しています。";
  }

  return "";
}

function buildJapaneseFallbackSummary(event) {
  const text =
    `${event.titleEn || event.title || ""}\n${event.summaryEn || event.summary || ""}`.toLowerCase();
  const extractedSummary = excerptText(
    normalizeWhitespace(
      String(event.summaryEn || event.summary || "")
        .replace(/\bLearn more\.?$/i, "")
        .replace(/\bUpdated [A-Za-z]+ \d{1,2}, \d{4}:.*$/i, "")
        .replace(
          /(?:GA|Preview|Public Preview|Private Preview)\s*date:\s*[^.\n]+/gi,
          "",
        )
        .trim(),
    ),
    280,
  );

  if (isLikelyJapanese(extractedSummary) && extractedSummary.length >= 12) {
    return extractedSummary;
  }

  const knownSummary = knownJapaneseRoadmapSummary(event);
  if (knownSummary) {
    return knownSummary;
  }

  if (
    /redesigned channels page/.test(
      String(event.titleEn || event.title || "").toLowerCase(),
    )
  ) {
    return "Copilot Studio の Channels ページを刷新。";
  }

  if (/planner agent chat/.test(text)) {
    return "Planner に組み込みの Agent チャットを追加し、自然言語でのQ&Aやタスク管理を強化。";
  }

  if (/planner agent in microsoft 365 copilot/.test(text)) {
    return "Microsoft 365 Copilot で Planner Agent を提供し、タスクとプラン管理を効率化。";
  }

  if (/work iq apis/.test(text) && /remote mcp server support/.test(text)) {
    return "Work IQ API からリモート MCP サーバーに接続し、外部ツール連携を安全に実行可能に。";
  }

  if (/intelliframe people labels/.test(text)) {
    return "Teams Rooms on Windows の IntelliFrame で会議室参加者の人物ラベル表示に対応。";
  }

  if (/multimodal capture in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで音声・画像・メモのマルチモーダル取り込みに対応。";
  }

  if (/simplified design for the microsoft 365 copilot app/.test(text)) {
    return "Microsoft 365 Copilot アプリの画面構成を刷新し、チャット導線と操作性を改善。";
  }

  if (/edit your document with copilot in powerpoint in government clouds/.test(text)) {
    return "政府機関クラウド環境の PowerPoint で Copilot による資料作成・編集を利用可能に。";
  }

  if (/sql server support in microsoft copilot studio/.test(text)) {
    return "Copilot Studio の Azure SQL ナレッジ ソースにより、エージェントが Azure SQL に保存された業務データを参照できるようになります。";
  }

  if (/use copilot chat after a call in queues app/.test(text)) {
    return "キュー アプリで録音済み通話後に Copilot Chat を使い、要点把握、洞察確認、顧客課題の解決を効率化できます。";
  }

  if (/intelligent call recaps in queues app/.test(text)) {
    return "キュー アプリで録音済み通話の AI 要約、主要な議論ポイント、フォローアップ アクションを確認できるようになります。";
  }

  if (/language support for summarize in classic outlook/.test(text)) {
    return "従来の Outlook で、コンテンツの言語と Outlook の表示言語が異なる場合に Copilot の要約応答の言語を選択できます。";
  }

  if (
    /copilot chat in outlook expands to reason over inbox, calendar, and enterprise data/.test(
      text,
    )
  ) {
    return "Outlook の Copilot Chat が、受信トレイ、予定表、その他のエンタープライズ データを横断した推論に対応します。";
  }

  if (
    event.titleJa &&
    event.titleJa !== (event.titleEn || event.title) &&
    event.titleJa.length >= 8
  ) {
    return `${event.titleJa} に関する更新。`;
  }

  const audienceText =
    event.roleTags && event.roleTags.length > 0
      ? ` 主な対象は ${event.roleTags.join(" / ")} です。`
      : "";
  const sourceText =
    event.sourceFamily === "Tech Community"
      ? "公式ブログ由来の更新です。"
      : event.sourceFamily === "Roadmap"
        ? `Microsoft 365 Roadmap 由来の更新です${event.roadmapIds?.[0] ? ` (Roadmap ${event.roadmapIds[0]})` : ""}。`
        : "公開ドキュメント由来の更新です。";
  const compactTitle = String(event.title ?? "").replace(
    /\s*\[[^\]]+\]\s*$/g,
    "",
  );
  return normalizeWhitespace(
    `${event.productArea} の更新です。${compactTitle} に関する内容で、${stageDescription(event.releaseStage)}。${sourceText}${audienceText}`,
  );
}

function knownJapaneseRoadmapTitle(event) {
  const text =
    `${event.titleEn || event.title || ""}\n${event.summaryEn || event.summary || ""}`.toLowerCase();

  if (/^copilot studio: agent triggers for gcc\s*high(?:\n|$)/.test(text)) {
    return "Copilot Studio: GCC High のエージェント トリガー";
  }

  if (/finops - agent value metrics/.test(text)) {
    return "Microsoft Agent 365 のエージェント価値指標";
  }

  if (/learning agent personalization updates/.test(text)) {
    return "Learning Agent のパーソナライズを強化";
  }

  if (/^microsoft dataverse: create dataverse agent users with microsoft entra agent 's user account(?:\n|$)/.test(text)) {
    return "Microsoft Entra のエージェント ID で Dataverse エージェント ユーザーを作成";
  }

  if (/^dynamics 365 contact center: orchestrate conversation distribution with natural language playbooks(?:\n|$)/.test(text)) {
    return "自然言語のプレイブックで会話の配分を管理";
  }

  if (/sharepoint: prompt gallery in copilot/.test(text)) {
    return "SharePoint の Copilot にプロンプト ギャラリーを追加";
  }

  if (/empower erp users with microsoft 365 copilot chat, combining erp and workplace intelligence for fast decisions/.test(text)) {
    return "Microsoft 365 Copilot Chat で ERP と職場の情報を活用し、迅速な意思決定を支援";
  }

  if (/copilotforce - salesforce plugin launched in microsoft 365 copilot/.test(text)) {
    return "Microsoft 365 Copilot 向け Salesforce プラグイン「Copilotforce」を提供";
  }

  if (/^microsoft teams:\s*ai-generated meeting memory\b/i.test(event.titleEn || event.title || "")) {
    return "Teams で AI 生成の会議メモリによる情報保持に対応";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] full refresh of custom connectors datasource/.test(text)) {
    return "Graph API でカスタム コネクタのデータソースを完全同期";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] customers can connect m365 copilot with trello to organize boards and cards with copilot connector/.test(text)) {
    return "Trello のボードとカードを Copilot コネクタで整理";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] customers can connect m365 copilot with pagerduty to access escalation policies and on-call schedules with copilot connector/.test(text)) {
    return "Copilot コネクタで PagerDuty のエスカレーション ポリシーとオンコール スケジュールにアクセス";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] customers can connect m365 copilot with zendesk tickets to triage and resolve customer issues with copilot connector/.test(text)) {
    return "Copilot コネクタで Zendesk チケットをトリアージ・解決";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] graph api enhancements for better relevance\s*&\s*ux/.test(text)) {
    return "Graph API でカスタム コネクタの関連性と UX を向上";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\].*compliance sensitivity labels for custom connectors/.test(text)) {
    return "カスタム コネクタでコンプライアンス機密ラベルに対応";
  }

  if (/microsoft edge: summarization, translation, and citation will soon be supported by microsoft copilot and microsoft 365 copilot chat in our menus/.test(text)) {
    return "Edge の選択テキスト向け Copilot 要約・翻訳・引用機能の提供を中止";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot chat\] agent mode in word enables conversational support to create, edit and refine document content from chat/.test(text)) {
    return "Word の Copilot Chat Agent mode で文書を作成・編集・改良";
  }

  if (/microsoft copilot \(microsoft 365\): copilot can edit your document by default in word/.test(text)) {
    return "Word での Copilot による既定のドキュメント編集";
  }

  if (/microsoft copilot \(microsoft 365\): copilot workspaces updates/.test(text)) {
    return "Work IQ による Copilot ワークスペースの提案と共同作業";
  }

  if (/microsoft copilot \(microsoft m365\): delegated prompt publishing for organization prompts/.test(text)) {
    return "組織プロンプトの公開をユーザーやグループに委任";
  }

  if (/microsoft copilot \(microsoft 365\): microsoft 365 copilot search supports sharepoint online custom properties search/.test(text)) {
    return "Microsoft 365 Copilot Search で SharePoint Online のカスタム プロパティ検索に対応";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] users can create agents scoped on custom connector containers/.test(text)) {
    return "カスタム コネクタのコンテナーを対象としたエージェントを作成";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] user can create agents scoped on specific item\/ container using url/.test(text)) {
    return "URL で特定のアイテムまたはコンテナーを対象とするエージェントを作成";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] users can explore third-party content in copilot chat with deep citations and side-by-side previews/.test(text)) {
    return "Copilot Chat でサードパーティ コンテンツを詳細な引用と並列プレビューで表示";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] admins can govern and manage federated copilot connectors in microsoft 365 admin center/.test(text)) {
    return "Microsoft 365 管理センターでフェデレーション Copilot コネクタを管理";
  }

  if (/microsoft copilot \(microsoft 365\): \[copilot extensibility\] improve discovery of champion connector prompts for users/.test(text)) {
    return "Champion コネクタ プロンプトの検出を改善";
  }

  if (/onenote: summary and q&a in onenote mobile with copilot \(iphone\)/.test(text)) {
    return "Copilot を使用した OneNote モバイルの概要と Q&A (iPhone)";
  }

  if (/work iq: execute \(recipes\)/.test(text)) {
    return "Work IQ: レシピを実行";
  }

  if (/work iq: listen/.test(text)) {
    return "Work IQ: イベントをリッスン";
  }

  if (/work iq: dynamic skills/.test(text)) {
    return "Work IQ: 動的スキル";
  }

  if (/microsoft copilot studio: supercharge your workflows with computer use/.test(text)) {
    return "Microsoft Copilot Studio: コンピューターの使用でワークフローを強化します";
  }

  if (/run multiple sales order agents per company with smarter item matching/.test(text)) {
    return "Dynamics 365 Business Central: 会社ごとに複数の Sales Order Agent を実行し、品目照合と関連性フィルターを強化";
  }

  if (/outlook: account selector in outlook copilot side pane/.test(text)) {
    return "Outlook Copilot サイド ウィンドウのアカウント切り替えに対応";
  }

  if (/copilot in powerpoint for government clouds/.test(text)) {
    return "政府機関クラウドで PowerPoint の Copilot を利用可能に";
  }

  if (/microsoft purview: data security triage agent in data loss prevention - reasoning trace and confidence score/.test(text)) {
    return "Microsoft Purview: DLP の Data Security Triage Agent に推論トレースと信頼スコアを追加";
  }

  if (/microsoft teams: run smb admin tasks faster with microsoft 365 admin agent/.test(text)) {
    return "Microsoft Teams で Microsoft 365 Admin Agent による SMB 管理を効率化";
  }

  if (/microsoft copilot \(microsoft 365\): powerpoint agent/.test(text)) {
    return "PowerPoint Agent で洗練されたプレゼンテーションを作成";
  }

  if (/dynamics 365 contact center: unified routing - use overflow actions to protect customer experience for direct inward calls/.test(text)) {
    return "Dynamics 365 Contact Center: 統合ルーティング - オーバーフロー アクションで直通着信の顧客体験を保護";
  }

  if (/support permission sync missed in incremental crawl/.test(text)) {
    return "増分クロール時のアクセス許可の同期漏れに対応";
  }

  if (/enable semantic data understanding for agentic use/.test(text)) {
    return "Dataverse でエージェント向けのセマンティックなデータ理解を実現";
  }

  if (/manage intraday operations with ai agent/.test(text)) {
    return "Dynamics 365 Customer Service の AI エージェントで日中業務を管理";
  }

  if (/dynamics 365 contact center: administrator experiences - use service operations agent/.test(text)) {
    return "Dynamics 365 Contact Center: Service Operations Agent で設定・導入・変更確認を迅速化";
  }

  if (/reference an email with work iq when using edit with copilot in powerpoint/.test(text)) {
    return "PowerPoint で Copilot 編集時に Work IQ のメールを参照可能に";
  }

  if (/improve engagement and message timing with outreach optimization agent/.test(text)) {
    return "Dynamics 365 Customer Insights - Journeys: Outreach Optimization Agent で顧客エンゲージメントと配信タイミングを最適化";
  }

  if (/increase ai accuracy by grounding agents in customer insights/.test(text)) {
    return "Dynamics 365 Customer Insights - Data: 顧客インサイトに基づきエージェントの AI 精度を向上";
  }

  if (/build dataverse solutions with coding agents using dataverse skills/.test(text)) {
    return "Work IQ と Dataverse スキルを活用して、コーディング エージェントで Dataverse ソリューションを構築";
  }

  if (/word: legal plugins in copilot/.test(text)) {
    return "Copilot の法務プラグイン";
  }

  if (/^word: legal plugin\b/.test(text)) {
    return "Word: 法務プラグイン";
  }

  if (/microsoft 365 admin center:\s*usage reports?\s*[–—-]\s*microsoft 365 copilot connectors/.test(text)) {
    return "Microsoft 365 管理センターに Copilot コネクタの利用状況レポートを追加";
  }

  if (/new microsoft 365 copilot usage reports for copilot search, connectors, and agents for us government customers/.test(text)) {
    return "米国政府機関向けに Microsoft 365 Copilot の使用状況レポートを提供";
  }

  if (/improve customer outcomes with service agent in microsoft 365 copilot/.test(text)) {
    return "Dynamics 365 Customer Service の Service Agent で顧客対応を改善";
  }

  if (/use copilot cowork to orchestrate insights and actions across dynamics 365 erp/.test(text)) {
    return "Dynamics 365 Finance and Operations で Copilot Cowork が洞察とアクションを調整";
  }

  if (/classify emails by category and subcategory with case management agent/.test(text)) {
    return "Case Management Agent でメールをカテゴリ・サブカテゴリ別に分類";
  }

  if (/boost agent performance with optimal tool execution paths in dynamics 365 erp mcp/.test(text)) {
    return "Dynamics 365 ERP MCP で最適なツール実行経路によりエージェント性能を向上";
  }

  if (/enhance dataverse record descriptions for copilot \/mention/.test(text)) {
    return "Copilot の /mention で Dataverse レコードの説明を強化";
  }

  if (/create dataverse agent users with microsoft entra agent identity/.test(text)) {
    return "Microsoft Entra エージェント ID で Dataverse エージェント ユーザーを作成";
  }

  if (/use dynamics 365 sales skills in microsoft 365 copilot cowork/.test(text)) {
    return "Microsoft 365 Copilot Cowork で Dynamics 365 Sales のスキルを利用";
  }

  if (
    /use copilot in your search tab in the microsoft 365 copilot mobile app/.test(
      text,
    )
  ) {
    return "Microsoft 365 Copilot モバイル アプリの検索タブで Copilot を使用する";
  }

  if (/work iq: updating documents in office/.test(text)) {
    return "Work IQ: Office でのドキュメント更新";
  }

  if (/work iq: upload/.test(text)) {
    return "Work IQ: アップロード";
  }

  if (/work iq: human in the loop/.test(text)) {
    return "Work IQ: 人間の入力や承認に対応";
  }

  if (/microsoft viva: agent metrics for custom reporting in insights analyst workbench/.test(text)) {
    return "Microsoft Viva: Insights アナリスト ワークベンチでのカスタム レポート用のエージェント メトリック";
  }

  if (/copilot response personalization - memory citations/.test(text)) {
    return "Copilot の応答のパーソナライゼーション - メモリの引用";
  }

  if (/delete meeting generated content in recap/.test(text)) {
    return "会議の要約から会議で生成されたコンテンツを削除";
  }

  if (/are bigger agents better\? how to design agents that scale/.test(text)) {
    return "大規模なエージェントほど優れているのか？スケーラブルなエージェントの設計方法";
  }

  if (/now smarter with visuals.*embedded images/.test(text)) {
    return "Copilot Chat で埋め込み画像を活用し、回答精度を向上";
  }

  if (
    /copilot chat can now better match search results from text that appears inside images embedded in word and powerpoint files/.test(
      text,
    )
  ) {
    return "Copilot Chat で Word・PowerPoint 内の画像テキスト検索を改善";
  }

  if (/agent sharing amongst makers/.test(text)) {
    return "Copilot Studio で作成者間のエージェント共有に対応";
  }

  if (/ai-powered notes for in-person meetings with facilitator in teams rooms on android/.test(text)) {
    return "Teams Rooms on Android の対面会議で Facilitator の AI メモに対応";
  }

  if (/ai-powered notes for in-person meetings with facilitator in teams rooms on windows/.test(text)) {
    return "Teams Rooms on Windows の対面会議で Facilitator の AI メモに対応";
  }

  if (/proactive push notifications for the microsoft 365 copilot mobile app/.test(text)) {
    return "Microsoft 365 Copilot モバイル アプリでプロアクティブなプッシュ通知に対応";
  }

  if (/work with subcontractors without additional licenses/.test(text)) {
    return "Dynamics 365 Field Service: 追加のライセンスなしで下請け業者と連携";
  }

  if (/microsoft copilot in field service mobile app/.test(text)) {
    return "Dynamics 365 Field Service: Field Service モバイル アプリの Microsoft Copilot";
  }

  if (/dspm-copilot readiness and data explorer/.test(text)) {
    return "DSPM-Copilot の準備とデータ エクスプローラー";
  }

  if (/intelliframe people labels in teams rooms on windows/.test(text)) {
    return "Windows 上の Teams Rooms の IntelliFrame 人物ラベル";
  }

  if (/multimodal capture in copilot notebooks \(windows\)/.test(text)) {
    return "Copilot ノートブックでのマルチモーダル キャプチャ (Windows)";
  }

  if (/ground microsoft 365 copilot chat in edge for business in your open onedrive and sharepoint documents/.test(text)) {
    return "Edge for Business の Copilot Chat が開いている OneDrive・SharePoint ドキュメントに基づく回答に対応";
  }

  if (/power platform governance and administration: maker guidelines/.test(text)) {
    return "Power Platform のガバナンスと管理: 作成者向けガイドラインを提供";
  }

  if (/copilot chat in outlook expands to reason over inbox, calendar, and enterprise data/.test(text)) {
    return "Outlook の Copilot Chat が受信トレイ、カレンダー、エンタープライズ データの推論に対応";
  }

  if (/newly created declarative agents now understand referenced scanned pdfs/.test(text)) {
    return "新規作成した宣言型エージェントで、参照したスキャン済み PDF を理解可能に";
  }

  if (/power bi reports as references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで Power BI レポートを参照可能に";
  }

  if (
    /data lifecycle management.*insights and policy recommendations/.test(
      text,
    )
  ) {
    return "Purview データ ライフサイクル管理: Copilot と AI アプリの利用状況分析・ポリシー推奨";
  }

  if (/planner: available in outlook/.test(text)) {
    return "プランナー: Outlook で利用可能";
  }

  if (/planner: capabilities in microsoft cowork/.test(text)) {
    return "Microsoft Cowork で Planner のプラン・タスク管理に対応";
  }

  if (
    /new copilot notebooks design in the microsoft 365 copilot app \(ios\)/.test(
      text,
    )
  ) {
    return "Microsoft 365 Copilot アプリ (iOS) の Copilot ノートブックを刷新";
  }

  if (/work iq apis - endpoints: declarative agent access/.test(text)) {
    return "Work IQ API - エンドポイント: 宣言型エージェント アクセス";
  }

  if (/updated ui for copilot chat entry point in word, excel and powerpoint apps/.test(text)) {
    return "Word、Excel、PowerPoint アプリの Copilot Chat エントリ ポイントの UI を更新";
  }

  if (/improvements to agent evaluations experience/.test(text)) {
    return "エージェント評価エクスペリエンスの改善";
  }

  if (/save ai-generated filters in planner agent chat/.test(text)) {
    return "AI で生成されたフィルターを Planner エージェント チャットに保存します";
  }

  if (/attach and reference an image.*agent mode/.test(text)) {
    return "PowerPoint の Agent Mode で画像の添付・参照に対応";
  }

  if (
    /reference an email with work iq when using edit with copilot in powerpoint/.test(
      text,
    )
  ) {
    return "PowerPoint の Copilot 編集で Work IQ からメールを参照可能に";
  }

  if (
    /reference files saved in sharepoint libraries and onedrive folders when creating a presentation with agent mode in powerpoint/.test(
      text,
    )
  ) {
    return "PowerPoint の Agent Mode で SharePoint・OneDrive のファイルを参照可能に";
  }

  if (/forecast planned maintenance demand/.test(text)) {
    return "Dynamics 365 Field Service: 計画メンテナンスの需要予測に対応";
  }

  if (/powerpoint: skills in brand kit/.test(text)) {
    return "PowerPoint: ブランド キットでスキル (.md ファイル) を利用可能に";
  }

  if (/polished html reports by default in sharepoint/.test(text)) {
    return "SharePoint の Copilot: HTML レポートにデザインを自動適用";
  }

  if (/microsoft edge: skills recorder/.test(text)) {
    return "Microsoft Edge: Copilot Cowork のスキル レコーダー";
  }

  if (/local inferencing/.test(text)) {
    return "Microsoft 365 Copilot: ローカル推論に対応";
  }

  if (/data security triage agent summaries and categorizations for dlp alerts/.test(text)) {
    return "DLP アラートのデータ セキュリティ トリアージ エージェントの要約・分類を Defender XDR で提供";
  }

  if (/agents usage report/.test(text)) {
    return "Microsoft 365 管理センター: エージェントの使用状況レポート";
  }

  if (/teams meetings in copilot notebooks/.test(text)) {
    return "Copilot ノートブックでの Teams ミーティング";
  }

  if (/csv and tsv references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで CSV・TSV ファイルを参照可能に";
  }

  if (/jpg and png references in copilot notebooks/.test(text)) {
    return "Copilot ノートブックで JPG・PNG ファイルを参照可能に";
  }

  if (/new copilot notebooks design.*(?:dod|gcc)/.test(text)) {
    return "DoD・GCC・GCC High 向け Copilot ノートブックの新デザイン";
  }

  if (/get actionable suggestions from copilot in your copilot page/.test(text)) {
    return "Copilot Pages で実用的な編集提案を取得可能に";
  }

  if (/sharepoint: html pages/.test(text)) {
    return "SharePoint で HTML ページを作成・公開可能に";
  }

  if (/add agents and skills from the plus menu/.test(text)) {
    return "Copilot のプラス メニューからエージェントとスキルを追加可能に";
  }

  if (/writing blocks in m365 copilot/.test(text)) {
    return "Microsoft Copilot で Writing Blocks を利用可能に";
  }

  if (
    /copilot improved long files navigation using document structure, enabling more accurate answers and clearer citations/.test(
      text,
    )
  ) {
    return "Copilot が文書構造を活用した長文ファイル ナビゲーションを強化";
  }

  return "";
}

function buildJapaneseFallbackTitle(event) {
  const text =
    `${event.titleEn || event.title || ""}\n${event.summaryEn || event.summary || ""}`.toLowerCase();
  const normalizedTitle = String(event.titleEn || event.title || "")
    .replace(/^microsoft copilot \(microsoft 365\):\s*/i, "")
    .replace(/^microsoft copilot studio:\s*/i, "")
    .replace(/^microsoft copilot:\s*/i, "")
    .replace(/^microsoft viva:\s*/i, "")
    .replace(/^microsoft purview:\s*/i, "")
    .replace(/^microsoft 365 admin center:\s*/i, "")
    .replace(/^outlook:\s*/i, "")
    .replace(/^onedrive:\s*/i, "")
    .replace(/^sharepoint:\s*/i, "")
    .replace(/^powerpoint:\s*/i, "")
    .replace(/^microsoft edge:\s*/i, "")
    .trim();
  const titleText = normalizedTitle.toLowerCase();

  const knownTitle = knownJapaneseRoadmapTitle(event);
  if (knownTitle) {
    return knownTitle;
  }

  if (/welcome to the .*blog|launch of the .*blog/.test(text)) {
    return `${event.productArea} 公式ブログ開始`;
  }

  if (/agent evaluation/.test(text)) {
    return `${event.productArea} のエージェント評価`;
  }

  if (/data security triage agent|triage agent.*insider risk/.test(text)) {
    return `内部リスク管理のデータ セキュリティ トリアージ エージェントを強化`;
  }

  if (/dlp policy change insights?/.test(text)) {
    return `Security Copilot で DLP ポリシー変更の説明を自動生成`;
  }

  if (/security|governance|analytics/.test(text)) {
    return `${event.productArea} のセキュリティ・管理・分析機能を強化`;
  }

  if (/copilot in word/.test(text)) {
    return `Word の Copilot 機能強化`;
  }

  if (/redesigned channels page/.test(text)) {
    return `Channels ページを刷新`;
  }

  if (/code interpreter/.test(text)) {
    return `コード インタープリタ機能の拡張`;
  }

  if (/onedrive/.test(text) && /summary/.test(text)) {
    return `OneDrive 共有時の Copilot 要約に対応`;
  }

  if (/enhanced m365 copilot memory|personalized with work data/.test(text)) {
    return `Microsoft Copilot Memory の個人最適化を強化`;
  }

  if (/create word documents from copilot notebooks/.test(text)) {
    return `Copilot ノートブック から Word 文書生成に対応`;
  }

  if (/create excel spreadsheets from copilot notebooks/.test(text)) {
    return `Copilot ノートブック から Excel 作成に対応`;
  }

  if (/outlook emails in copilot notebooks/.test(text)) {
    return `Copilot ノートブックで Outlook メールを参照可能に`;
  }

  if (
    /vision in microsoft 365 copilot/.test(text) &&
    /desktop screen/.test(text) &&
    /mobile camera/.test(text)
  ) {
    return `Microsoft 365 Copilot の Vision で画面共有・モバイル カメラの内容分析に対応`;
  }

  if (/web link as a reference in copilot notebooks/.test(text)) {
    return `Copilot ノートブック で Web リンクを参照元に追加可能に`;
  }

  if (/quickly edit an image in powerpoint/.test(text)) {
    return `PowerPoint で画像の即時編集に対応`;
  }

  if (
    /reference an attached powerpoint deck.?s style.*agent mode in powerpoint/.test(
      text,
    )
  ) {
    return `PowerPoint の Agent Mode で添付資料のスタイルを新規プレゼンテーションに適用可能に`;
  }

  if (/create interactive visuals in copilot pages/.test(text)) {
    return `Copilot Pages でインタラクティブな可視化を作成可能に`;
  }

  if (
    /create a presentation with copilot in powerpoint directly from the powerpoint web app/.test(
      text,
    )
  ) {
    return `PowerPoint Web App から直接 Copilot でプレゼンテーション作成に対応`;
  }

  if (/copilot pages/.test(text) && /outlook mobile|android/.test(text)) {
    return `Outlook モバイルで Copilot Pages の閲覧・編集・共有に対応`;
  }

  if (/ai-generated meeting archive/.test(text)) {
    return `Teams で AI 生成の会議アーカイブに対応`;
  }

  if (/copilot search suggestions for outlook/.test(text)) {
    return `Outlook の Copilot 検索候補を強化`;
  }

  if (/triage your inbox on-the-go with copilot voice/.test(text)) {
    return `Outlook mobile の Copilot 音声で受信トレイ整理に対応`;
  }

  if (/discover copilot actions in file preview/.test(text)) {
    return `ファイル プレビューで Copilot アクション提案を表示`;
  }

  if (/scatter image effect/.test(text)) {
    return `Copilot で scatter image effect に対応`;
  }

  if (/copilot settings.*optimize view/.test(text)) {
    return `管理センターの Copilot 設定を最適化ビューへ刷新`;
  }

  if (/agents usage report/.test(text)) {
    return `管理センターに Agents 利用レポートを追加`;
  }

  if (/list email attachments/.test(text)) {
    return `Microsoft Copilot でメール添付ファイル一覧に対応`;
  }

  if (/export copilot metrics/.test(text)) {
    return `Copilot Dashboard でメトリクスのエクスポートに対応`;
  }

  if (/intelligent summaries in copilot dashboard/.test(text)) {
    return `Copilot Dashboard にインテリジェント要約を追加`;
  }

  if (/satisfaction rate metric/.test(text)) {
    return `Copilot Dashboard に満足度メトリクスを追加`;
  }

  if (/new copilot metrics available/.test(text)) {
    return `Copilot 向け新規メトリクスを追加`;
  }

  if (/deeper copilot insights/.test(text) && /power bi filtering/.test(text)) {
    return `Power BI フィルタリング強化で Copilot インサイトを拡充`;
  }

  if (/researcher council/.test(text)) {
    return `Researcher Council を追加`;
  }

  if (/researcher agent for gcc/.test(text)) {
    return `GCC で Researcher Agent に対応`;
  }

  if (/employee self-service agent in m365 copilot/.test(text)) {
    return `Microsoft Copilot に従業員セルフサービス Agent を追加`;
  }

  if (/critique in researcher/.test(text)) {
    return `Researcher に Critique 機能を追加`;
  }

  if (/researcher output formats/.test(text)) {
    return `Researcher の出力形式を拡張`;
  }

  if (/project manager agent/.test(text)) {
    return `Microsoft Copilot に Project Manager Agent を追加`;
  }

  if (/audio overviews/.test(text)) {
    return `Word 文書上部から音声概要にアクセス可能に`;
  }

  if (/mind maps in copilot notebooks/.test(text)) {
    return `Copilot ノートブック に Mind Maps を追加`;
  }

  if (/engage private content in m365 copilot/.test(text)) {
    return `Microsoft Copilot でプライベート コンテンツ活用を強化`;
  }

  if (/create and edit images with the model of your choice/.test(text)) {
    return `PowerPoint で画像生成・編集モデルを選択可能に`;
  }

  if (/anthropic models/.test(titleText)) {
    return `Anthropic モデルのユーザー・グループ別有効化に対応`;
  }

  if (/enterprise data protection/.test(text) && /edge/.test(text)) {
    return `Edge の Rewrite by Copilot でエンタープライズ データ保護に対応`;
  }

  if (/address bar/.test(text) && /summarizing webpages/.test(text)) {
    return `Edge アドレスバーで要約提案を表示`;
  }

  if (/copilot new tab page/.test(text)) {
    return `Edge の Copilot New Tab Page を刷新`;
  }

  if (/purview in microsoft admin center/.test(text)) {
    return `Microsoft 管理センターで Purview 管理に対応`;
  }

  if (/inline dlp/.test(text) && /prompts/.test(text)) {
    return `Copilot プロンプト向け Inline DLP に対応`;
  }

  if (
    /data loss prevention/.test(text) &&
    /sensitivity labels|all storage locations|safeguard prompts/.test(text)
  ) {
    return `Purview DLP で Copilot の機密データ保護を強化`;
  }

  if (/embedded images/.test(text)) {
    return `埋め込み画像を使った応答精度向上に対応`;
  }

  if (/adobe experience manager/.test(text)) {
    return `Adobe Experience Manager の企業アセット参照に対応`;
  }

  if (/news page in sharepoint sites/.test(text)) {
    return `SharePoint サイトの News ページを刷新`;
  }

  if (/new web part for faqs/.test(text)) {
    return `SharePoint に FAQ 用新規 web part を追加`;
  }

  if (/federated copilot connectors/.test(text)) {
    return `Federated Copilot Connectors に対応`;
  }

  if (/domain exclusion for web grounding/.test(text)) {
    return `Web grounding のドメイン除外に対応`;
  }

  if (/custom skills/.test(text) && /sharepoint/.test(text)) {
    return `SharePoint で custom skills による AI 拡張に対応`;
  }

  if (/lists as a knowledge source/.test(text)) {
    return `SharePoint と OneDrive の Lists を agent の知識ソースに対応`;
  }

  if (/dynamic topics/.test(text)) {
    return `Dynamic Topics を追加`;
  }

  if (/edit with the model of your choice in powerpoint/.test(text)) {
    return `PowerPoint で使用モデルを選択可能に`;
  }

  if (/planner agent in group-based basic plans/.test(text)) {
    return `グループベースの basic plans で Planner Agent に対応`;
  }

  if (/planner agent chat/.test(text)) {
    return `Planner Agent チャットを追加`;
  }

  if (/planner agent in microsoft 365 copilot/.test(text)) {
    return `Microsoft 365 Copilot に Planner Agent を追加`;
  }

  if (/work iq apis/.test(text) && /remote mcp server support/.test(text)) {
    return `Work IQ API でリモート MCP サーバー連携に対応`;
  }

  if (/intelliframe people labels in teams rooms on windows/.test(text)) {
    return `Teams Rooms (Windows) の IntelliFrame に人物ラベルを追加`;
  }

  if (/multimodal capture in copilot notebooks/.test(text)) {
    return `Copilot ノートブックでマルチモーダル キャプチャに対応`;
  }

  if (/simplified design for the microsoft 365 copilot app/.test(text)) {
    return `Microsoft 365 Copilot アプリのデザインを簡素化`;
  }

  if (/edit your document with copilot in powerpoint in government clouds/.test(text)) {
    return `政府機関クラウドの PowerPoint で Copilot 文書編集に対応`;
  }

  if (/overview experience/.test(text) && /agent dashboard/.test(text)) {
    return `Agent Dashboard の概要とエージェント カテゴリを刷新`;
  }

  if (/submit agent to agent store/.test(text)) {
    return `Agent Builder から Agent Store へ申請可能に`;
  }

  if (/generate text for a powerpoint slide using slide context/.test(text)) {
    return `PowerPoint のスライド文面生成を強化`;
  }

  if (/content sources in copilot chat/.test(text)) {
    return `Copilot Chat のコンテンツ ソース表示を強化`;
  }

  if (/copilot can edit your document in powerpoint/.test(text)) {
    return `PowerPoint で Copilot による文書編集に対応`;
  }

  if (
    /prepare for your meeting with copilot chat in outlook mobile/.test(text)
  ) {
    return `Outlook mobile で会議準備向け Copilot Chat に対応`;
  }

  if (
    /copilot notebooks?/.test(text) &&
    /overview|summary|insights/.test(text)
  ) {
    return `Copilot ノートブック の要約・インサイトを強化`;
  }

  if (/share (?:your )?agents? (?:to|with) teams?/.test(titleText)) {
    return `Teams にエージェントを共有可能に`;
  }

  if (/find meetings? based on topics?/.test(titleText)) {
    return `トピック・キーワードで会議を検索可能に`;
  }

  if (/copilot chat available when using copilot search/.test(titleText)) {
    return `Copilot Search 利用時に Copilot Chat を利用可能に`;
  }

  if (COPILOT_CHAT_OPEN_OFFICE_FILES_PATTERN.test(titleText)) {
    return `Copilot Chat で Word・Excel・PowerPoint ファイルを直接開けるように`;
  }

  if (
    COPILOT_IPHONE_PREVIEW_CHAT_PATTERN.test(titleText) &&
    /iphone/.test(titleText)
  ) {
    return `iPhone の Copilot アプリで Word・Excel・PowerPoint をプレビューしながらチャット可能に`;
  }

  if (
    COPILOT_CHAT_CENTERED_CREATE_PATTERN.test(titleText) &&
    /iphone/.test(titleText) &&
    /ipad/.test(titleText)
  ) {
    return `iPhone・iPad の Copilot アプリで新規ドキュメント作成のチャット中心体験に対応`;
  }

  if (
    /copilot chat can now better match search results from scanned pdfs?/.test(
      titleText,
    ) &&
    /text inside images embedded in word, excel, and powerpoint/.test(titleText)
  ) {
    return `Copilot Chat で PDF・画像内テキストの検索精度を向上`;
  }

  if (
    /\[search ux\]/.test(titleText) &&
    /data sources in search/.test(titleText)
  ) {
    return `${event.productArea} の検索・チャットでデータ ソース表示をカスタマイズ可能に`;
  }

  if (
    /attach and reference an image/.test(titleText) &&
    /copilot in powerpoint/.test(titleText) &&
    /agent mode/.test(titleText)
  ) {
    return `PowerPoint の Agent Mode で画像の添付・参照に対応`;
  }

  if (/usage reports? - copilot chat for gcc/.test(titleText)) {
    return `管理センターに GCC 向け Copilot Chat 使用状況レポートを追加`;
  }

  if (
    /usage report for gcc high|copilot usage report.*gcc high/.test(titleText)
  ) {
    return `管理センターに GCC High・DoD 向け Microsoft Copilot 使用状況レポートを追加`;
  }

  if (
    /use agent 365 agents within microsoft 365 copilot chat and declarative agents/.test(
      titleText,
    )
  ) {
    return `Copilot Chat と宣言型エージェントで Agent 365 エージェントを利用可能に`;
  }

  if (
    /to safeguard sensitive information from external web search/.test(
      titleText,
    )
  ) {
    return `Microsoft Purview で外部 Web 検索向け DLP 保護を強化`;
  }

  if (
    /improved discovery of copilot connector sources/.test(text) &&
    /content source filter/.test(text)
  ) {
    return `コンテンツ ソース フィルターによる Copilot コネクタ ソース検出の改善`;
  }

  if (/referenced sources.*cited.*content|cited.*referenced sources/.test(text)) {
    return `Copilot の下書きに参照ソースの引用を表示`;
  }

  if (/manage built-?in.*agents?.*admin center|admin center.*manage.*built-?in.*agents?/.test(text)) {
    return `Teams 管理センターで組み込みエージェントを管理可能に`;
  }

  if (/license requests? page|dedicated.*license requests?/.test(text)) {
    return `管理センターに Copilot ライセンス申請専用ページを新設`;
  }

  if (/new rich answer cards?|rich answer cards?/.test(titleText)) {
    return `Copilot にリッチ回答カードを追加`;
  }

  if (/facilitator.*(?:detects?|answers?).*questions?/.test(text)) {
    return `Teams Facilitator が会議中の質問を自動検知・回答`;
  }

  if (/ad-?hoc room reservation/.test(text)) {
    return `Teams Rooms on Windows でアドホック会議室予約に対応`;
  }

  if (/workforce insights/.test(titleText)) {
    return `Copilot に Workforce Insights Agent を追加`;
  }

  if (/sql server support in microsoft copilot studio/.test(titleText)) {
    return `Microsoft Copilot Studio での SQL サーバーのサポート`;
  }

  if (/use copilot chat after a call in queues app/.test(titleText)) {
    return `キュー アプリでの通話後に Copilot チャットを使用する`;
  }

  if (/intelligent call recaps in queues app/.test(titleText)) {
    return `キュー アプリでのインテリジェントな通話の要約`;
  }

  if (/language support for summarize in classic outlook/.test(titleText)) {
    return `従来の Outlook での要約の言語サポート`;
  }

  if (
    /copilot chat in outlook expands to reason over inbox, calendar, and enterprise data/.test(
      titleText,
    )
  ) {
    return `Outlook の Copilot Chat が受信トレイ、カレンダー、エンタープライズ データの推論に対応`;
  }

  if (/mcp agents?.*interactive ui|interactive ui.*widgets?.*(?:mcp|government)/.test(text)) {
    return `政府機関クラウドで MCP エージェントのインタラクティブ UI に対応`;
  }

  if (/copilot enhanced topic assignment|enhanced topic assignment/.test(text)) {
    return `Viva で Copilot によるトピック割り当て精度を向上`;
  }

  if (/ai.?generated status reports?.*planner|planner.*ai.?generated status reports?/.test(text)) {
    return `Planner Agent に AI 生成ステータス レポート機能を追加`;
  }

  if (/outlook emails?.*copilot notebooks?|copilot notebooks?.*outlook emails?/.test(text)) {
    return `Copilot ノートブックで Outlook メールを参照可能に`;
  }

  if (/intelligent.*recap.*without.*(?:saving|retaining).*transcript|without.*transcript.*recap/.test(text)) {
    return `トランスクリプト保存不要でインテリジェント会議まとめを生成可能に`;
  }

  if (/copilot chat.*pop.?out|pop.?out.*copilot chat/.test(text)) {
    return `Outlook for Mac・iPad で Copilot Chat のポップアウトに対応`;
  }

  if (
    /ai-powered notes for in-person meetings with facilitator in teams rooms on android/.test(
      text,
    )
  ) {
    return `Android 上の Teams Rooms でのファシリテーターとの対面会議用の AI を活用したメモ`;
  }

  if (
    /ai-powered notes for in-person meetings with facilitator in teams rooms on windows/.test(
      text,
    )
  ) {
    return `Windows 上の Teams Rooms でのファシリテーターとの対面会議用の AI を活用したメモ`;
  }

  if (/flexible layouts?.*rich ux|da's.*flexible layouts?|makers.*flexible.*agents?/.test(text)) {
    return `宣言型エージェントでフレキシブル レイアウトとリッチ UI に対応`;
  }

  if (
    /(teams|meeting|meetings|chat|channel|outlook|inbox|voice|archive)/.test(
      titleText,
    )
  ) {
    if (/link unfurling/.test(titleText)) {
      return `${event.productArea} でアプリ・エージェントのリンク展開を改善`;
    }

    return `${event.productArea} の会議・チャット機能を更新`;
  }

  if (/custom engine agent/.test(text)) {
    const govEnv = /\bdod\b/i.test(text)
      ? "DoD"
      : /\bgcc[-\s]?h(?:igh)?\b/i.test(text)
        ? "GCC-H"
        : /\bgcc[-\s]?m\b/i.test(text)
          ? "GCC-M"
          : /\bgcc\b/i.test(text)
            ? "GCC"
            : null;
    if (govEnv) {
      return `${govEnv} のユーザーがカスタム エンジン エージェントを利用可能に`;
    }
    return `${event.productArea} でカスタム エンジン エージェントを利用可能に`;
  }

  if (
    /rich entity representation/.test(text) &&
    /connector/.test(text) &&
    /search results?/.test(text)
  ) {
    return `検索結果のコネクタのリッチ エンティティ表現に対応`;
  }

  if (/people skills.*removal and deletion admin control/.test(text)) {
    return `People Skills の削除管理コントロール`;
  }

  if (/connector|connect to|integration/.test(text)) {
    return `${event.productArea} の連携機能を拡張`;
  }

  if (
    /(pay-as-you-go|pricing|billing|cost|capacity|sku|message pack|prepurchase|license assignment|license management|licensing)/.test(
      titleText,
    )
  ) {
    return `${event.productArea} のライセンス・課金関連更新`;
  }

  if (/roadmap/.test(text) && /agent|copilot/.test(text)) {
    return normalizedTitle
      ? excerptText(normalizedTitle, 72)
      : `${event.productArea} の Roadmap 更新`;
  }

  if (/copilot in /.test(titleText)) {
    return `${event.productArea} の Copilot 機能を更新`;
  }

  if (normalizedTitle) {
    return `${event.productArea} の更新`;
  }

  return `${event.productArea} の更新`;
}

function roadmapProductArea(title, categories, source) {
  const text = `${title}\n${categories.join("\n")}`.toLowerCase();
  if (/^microsoft agent 365:/.test(text)) {
    return "Microsoft Agent 365";
  }

  if (/security copilot|copilot for security/.test(text)) {
    return "Security Copilot";
  }

  if (/^microsoft purview:|^purview:/.test(text)) {
    return "Microsoft Purview";
  }

  if (/^microsoft viva:|^viva:/.test(text)) {
    return "Microsoft Viva";
  }

  if (/^planner:|^microsoft planner:/.test(text)) {
    return "Planner";
  }

  if (/^sharepoint:|^microsoft sharepoint:/.test(text)) {
    return "SharePoint";
  }

  if (/^microsoft 365 app:/.test(text)) {
    return "Microsoft 365";
  }

  if (/^microsoft teams:|^teams:/.test(text)) {
    return "Microsoft Teams";
  }

  if (/^microsoft edge:|^edge:/.test(text)) {
    return "Microsoft Edge";
  }

  if (/^onenote:/.test(text)) {
    return "OneNote";
  }

  if (/^powerpoint:|^microsoft powerpoint:/.test(text)) {
    return "PowerPoint";
  }

  if (/^word:|^microsoft word:/.test(text)) {
    return "Word";
  }

  if (/^excel:|^microsoft excel:/.test(text)) {
    return "Excel";
  }

  if (/^outlook:/.test(text)) {
    return "Outlook";
  }

  if (/^power apps:/.test(text)) {
    return "Power Apps";
  }

  if (/^dynamics 365 field service:/.test(text)) {
    return "Dynamics 365 Field Service";
  }

  if (/^dynamics 365 customer service:/.test(text)) {
    return "Dynamics 365 Customer Service";
  }

  if (/^dynamics 365 contact center:/.test(text)) {
    return "Dynamics 365 Contact Center";
  }

  if (/^dynamics 365 customer insights(?:\s*[-:])/.test(text)) {
    return "Dynamics 365 Customer Insights";
  }

  if (/^power pages:/.test(text)) {
    return "Power Pages";
  }

  if (/^dynamics 365 finance and operations cross-app:/.test(text)) {
    return "Dynamics 365 Finance and Operations";
  }

  if (/^dynamics 365 finance:/.test(text)) {
    return "Dynamics 365 Finance";
  }

  if (/^dynamics 365 project operations:/.test(text)) {
    return "Dynamics 365 Project Operations";
  }

  if (/^microsoft dataverse:/.test(text)) {
    return "Microsoft Dataverse";
  }

  if (/^microsoft power platform governance and administration:/.test(text)) {
    return "Microsoft Power Platform";
  }

  if (/^dynamics 365 business central:/.test(text)) {
    return "Dynamics 365 Business Central";
  }

  if (/^dynamics 365 sales:/.test(text)) {
    return "Dynamics 365 Sales";
  }

  if (/^dynamics 365 supply chain management:/.test(text)) {
    return "Dynamics 365 Supply Chain Management";
  }

  if (/^microsoft 365:|^onedrive:/.test(text)) {
    return "Microsoft 365";
  }

  if (/copilot studio/.test(text)) {
    return "Copilot Studio";
  }

  return source.productArea || "Microsoft 365 Copilot";
}

function roadmapStatus(categories) {
  const normalized = categories.map((category) => category.toLowerCase());
  if (normalized.includes("cancelled") || normalized.includes("canceled")) {
    return "Retirement";
  }

  if (normalized.includes("launched")) {
    return "Launched";
  }

  if (normalized.includes("rolling out")) {
    return "Rolling out";
  }

  if (normalized.includes("in development")) {
    return "In development";
  }

  return "Update";
}

function roadmapTags(productArea, categories, releaseStage) {
  const releaseStageCategoryPattern =
    /^(?:cancelled|canceled|launched|rolling out|in development|general availability|preview|public preview|private preview)$/i;
  return [
    ...new Set([
      productArea,
      releaseStage,
      ...categories.filter(
        (category) => !releaseStageCategoryPattern.test(category),
      ),
    ]),
  ];
}

function cleanupRoadmapSummary(rawSummary) {
  const summary = stripHtmlText(rawSummary)
    .replace(/^(?:Business Value|Details)\s*:?\s*/i, "")
    .replace(
      /(?:GA|Preview|Public Preview|Private Preview)\s*date:\s*[^.\n]+/gi,
      "",
    )
    .replace(/\bmicrosfot\b/gi, "Microsoft")
    .replace(/\s+/g, " ")
    .trim();
  return excerptText(summary, 320);
}

function parseRoadmapRssFeed(source, xmlText) {
  const parsed = xmlParser.parse(xmlText);
  const items = toArray(parsed?.rss?.channel?.item);

  return items
    .map((item) => {
      const titleBeforeCleanup = normalizeWhitespace(readXmlText(item.title));
      const title = cleanupRoadmapTitle(titleBeforeCleanup);
      const rawSummary = readXmlText(
        item.description || item["content:encoded"] || "",
      );
      const categories = toArray(item.category)
        .map((category) => normalizeWhitespace(readXmlText(category)))
        .filter(Boolean);
      const link = normalizeWhitespace(readXmlText(item.link));
      const publishedAt = new Date(
        readXmlText(item["a10:updated"]) || item.pubDate || Date.now(),
      ).toISOString();
      const productArea = roadmapProductArea(title, categories, source);
      const releaseStage = roadmapStatus(categories);

      return {
        id: buildEventId(
          source.id,
          titleBeforeCleanup,
          publishedAt,
          readXmlText(item.guid) || link,
        ),
        title,
        summary: cleanupRoadmapSummary(rawSummary),
        summaryEn: cleanupRoadmapSummary(rawSummary),
        summaryJa: cleanupRoadmapSummary(rawSummary),
        url: link,
        documentCandidates: extractDocumentLinks(
          decodeHtmlEntities(`${readXmlText(item.description || "")}\n${readXmlText(item["content:encoded"] || "")}`),
          link || source.url,
        ),
        publishedAt,
        productArea,
        section: productArea,
        roadmapIds: extractRoadmapIds(rawSummary, [
          link,
          readXmlText(item.guid),
        ]),
        releaseStage,
        tags: roadmapTags(productArea, categories, releaseStage),
        categories,
      };
    })
    .filter((entry) => entry.title && entry.url)
    .filter((entry) => matchesKeywords(source, entry))
    .slice(0, source.maxItems ?? items.length);
}

const MRC_ROADMAP_DETAIL_LIMIT = 60;

/** MRC の Roadmap 項目を、RSS 版と同じ形のイベントに変換する。既存の ID は Roadmap ID で引き継ぐ。 */
export function mrcRoadmapItemsToEvents(source, items, existingEvents = []) {
  const existingIdByRoadmapId = new Map();
  for (const event of existingEvents) {
    if (event.sourceId !== source.id) continue;
    for (const roadmapId of event.roadmapIds || []) {
      const current = existingIdByRoadmapId.get(roadmapId);
      if (!current || String(event.publishedAt) > String(current.publishedAt)) {
        existingIdByRoadmapId.set(roadmapId, event);
      }
    }
  }

  return items
    .map((item) => {
      const roadmapId = String(item.id);
      const titleBeforeCleanup = normalizeWhitespace(item.title);
      const title = cleanupRoadmapTitle(titleBeforeCleanup);
      const link = `https://www.microsoft.com/microsoft-365/roadmap?id=${roadmapId}`;
      const publishedAt = new Date(item.modified || item.created || Date.now()).toISOString();
      const categories = [
        ...(item.products || []),
        ...(item.status ? [item.status] : []),
        ...(item.releaseRings || []),
        ...(item.platforms || []),
        ...(item.cloudInstances || []),
      ];
      const productArea = roadmapProductArea(title, categories, source);
      const releaseStage = roadmapStatus(categories);
      const summary = cleanupRoadmapSummary(item.description || "");

      return {
        id:
          existingIdByRoadmapId.get(roadmapId)?.id ||
          buildEventId(source.id, titleBeforeCleanup, publishedAt, link),
        title,
        summary,
        summaryEn: summary,
        summaryJa: summary,
        url: link,
        documentCandidates: extractDocumentLinks(
          decodeHtmlEntities(String(item.description || "")),
          link,
        ).concat((item.moreInfoUrls || []).flatMap((url) => extractDocumentLinks(`<a href="${url}">${url}</a>`, link))),
        publishedAt,
        productArea,
        section: productArea,
        roadmapIds: [roadmapId],
        releaseStage,
        tags: roadmapTags(productArea, categories, releaseStage),
        categories,
      };
    })
    .filter((entry) => entry.title);
}

/** MRC から Roadmap を取得する。新規・更新された項目だけ全文（詳細）で補い、変化のない項目は既存の要約を保つ。MRC が使えないときは失敗として投げる（RSS には切り替えない）。 */
async function collectMrcRoadmaps(source, existingEvents, client = new MrcClient()) {
  const listing = await listM365Roadmaps(client, source.mrcFilter);
  const existingByRoadmapId = new Map();
  for (const event of existingEvents) {
    if (event.sourceId !== source.id) continue;
    for (const roadmapId of event.roadmapIds || []) {
      const current = existingByRoadmapId.get(roadmapId);
      if (!current || String(event.publishedAt) > String(current.publishedAt)) existingByRoadmapId.set(roadmapId, event);
    }
  }

  const changed = listing.items
    .filter((item) => {
      const existing = existingByRoadmapId.get(String(item.id));
      return !existing || tokyoDateOnly(existing.publishedAt) !== tokyoDateOnly(item.modified || item.created);
    })
    .sort((left, right) => String(right.modified).localeCompare(String(left.modified)))
    .slice(0, MRC_ROADMAP_DETAIL_LIMIT);
  const detailed = new Map();
  for (const item of changed) {
    try {
      detailed.set(String(item.id), await getM365Roadmap(client, item.id));
    } catch {
      // 詳細が取れなくても一覧の要約で進める
    }
  }

  const items = listing.items.map((item) => {
    const id = String(item.id);
    if (detailed.has(id)) return detailed.get(id);
    const existing = existingByRoadmapId.get(id);
    return existing?.summaryEn ? { ...item, description: existing.summaryEn } : item;
  });
  return {
    events: mrcRoadmapItemsToEvents(source, items, existingEvents),
    complete: listing.complete,
    totalCount: listing.totalCount,
  };
}

function buildTranslationBatches(events, pickText, maxChars, maxItems) {
  const batches = [];
  let currentBatch = [];
  let currentChars = 0;

  for (const event of events) {
    const text = normalizeWhitespace(pickText(event));
    if (!text) {
      continue;
    }

    const estimatedChars = text.length + 48;
    const exceedsBatch =
      currentBatch.length >= maxItems ||
      currentChars + estimatedChars > maxChars;

    if (currentBatch.length > 0 && exceedsBatch) {
      batches.push(currentBatch);
      currentBatch = [];
      currentChars = 0;
    }

    currentBatch.push(event);
    currentChars += estimatedChars;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

function splitTranslatedBatch(translatedText, batch) {
  const matches = [
    ...String(translatedText ?? "").matchAll(
      /\[\[\[M365_DIGEST_(?:ITEM|TITLE)_(\d+)\]\]\]/g,
    ),
  ];
  const translatedByIndex = new Map();

  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index];
    const next = matches[index + 1];
    const itemIndex = Number.parseInt(current[1], 10);
    const start = current.index + current[0].length;
    const end = next ? next.index : translatedText.length;
    translatedByIndex.set(
      itemIndex,
      normalizeWhitespace(translatedText.slice(start, end)),
    );
  }

  return batch.map((event, index) => ({
    event,
    text: translatedByIndex.get(index) || "",
  }));
}

function shouldIgnoreCachedJapaneseTitle(titleJa, titleEn, productArea = "") {
  const genericTitles = new Set([
    `${productArea} の更新`,
    `${productArea} の Roadmap 更新`,
  ]);
  const genericMeetingTitle = `${productArea} の会議・チャット機能を更新`;
  const normalizedTitleEn = String(titleEn ?? "").toLowerCase();
  const expectedCustomEngineEnv = /custom engine agent/.test(normalizedTitleEn)
    ? /\bdod\b/.test(normalizedTitleEn)
      ? "DoD"
      : /\bgcc[-\s]?h(?:igh)?\b/.test(normalizedTitleEn)
        ? "GCC-H"
        : /\bgcc[-\s]?m\b/.test(normalizedTitleEn)
          ? "GCC-M"
          : /\bgcc\b/.test(normalizedTitleEn)
            ? "GCC"
            : ""
    : "";
  const knownTitle = knownJapaneseRoadmapTitle({ titleEn });
  return (
    !titleJa ||
    !isLikelyJapanese(titleJa) ||
    isMojibakeJapanese(titleJa) ||
    JAPANESE_TITLE_PREFIX_PATTERN.test(titleJa) ||
    titleJa === titleEn ||
    /(?:\.\.\.|…)\s*$/.test(titleJa) ||
    /\n/.test(titleJa) ||
    (knownTitle && titleJa !== knownTitle) ||
    genericTitles.has(titleJa) ||
    /副操縦士|コパイロット/.test(titleJa) ||
    /を接地する|を接地 |を接地$/.test(titleJa) ||
    titleJa === "Agent Dashboard の overview と agent categories を刷新" ||
    titleJa === "New 概要 experience in Agent Dashboard" ||
    titleJa === "Outlook Emails in Copilot ノートブック" ||
    // Reject titles where the translator preserved an English bracket tag at the start
    // (e.g. "[Copilot Search] ..." → should use buildJapaneseFallbackTitle instead)
    /^\[[A-Za-z]/.test(titleJa) ||
    (titleJa === "Microsoft 365 Copilot のライセンス・課金関連更新" &&
      !/(pay-as-you-go|pricing|billing|cost|capacity|sku|message pack|prepurchase|license assignment|license management|licensing)/.test(
        normalizedTitleEn,
      )) ||
    (/edit with the model of your choice in powerpoint/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== "PowerPoint で使用モデルを選択可能に") ||
    (/ai-generated meeting archive/.test(normalizedTitleEn) &&
      !/ai-generated meeting memory/.test(normalizedTitleEn) &&
      titleJa !== "Teams で AI 生成の会議アーカイブに対応") ||
    (/scatter image effect/.test(normalizedTitleEn) &&
      titleJa !== "Copilot で scatter image effect に対応") ||
    (/redesigned channels page/.test(normalizedTitleEn) &&
      titleJa !== "Channels ページを刷新") ||
    (/edit your document with copilot in powerpoint in government clouds/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== `政府機関クラウドの PowerPoint で Copilot 文書編集に対応`) ||
    (titleJa === genericMeetingTitle &&
      /\[search ux\].*data sources in search/.test(normalizedTitleEn)) ||
    (titleJa === genericMeetingTitle &&
      /admin center.*usage reports?|usage reports?.*copilot chat for gcc/.test(
        normalizedTitleEn,
      )) ||
    (titleJa === genericMeetingTitle &&
      /use agent 365 agents within microsoft 365 copilot chat and declarative agents/.test(
        normalizedTitleEn,
      )) ||
    (titleJa === `${productArea} の Copilot 機能を更新` &&
      /attach and reference an image/.test(normalizedTitleEn) &&
      /copilot in powerpoint/.test(normalizedTitleEn) &&
      /agent mode/.test(normalizedTitleEn)) ||
    (titleJa === genericMeetingTitle &&
      (!/(teams|meeting|meetings|chat|channel|outlook|inbox|voice|archive)/.test(
        normalizedTitleEn,
      ) ||
        COPILOT_CHAT_OPEN_OFFICE_FILES_PATTERN.test(normalizedTitleEn) ||
        COPILOT_IPHONE_PREVIEW_CHAT_PATTERN.test(normalizedTitleEn) ||
        COPILOT_CHAT_CENTERED_CREATE_PATTERN.test(normalizedTitleEn) ||
        /copilot search/.test(normalizedTitleEn) ||
        /share.*agents?.*teams?|find meetings? based on topics?|link unfurling/.test(
          normalizedTitleEn,
        ))) ||
    (titleJa === genericMeetingTitle &&
      /to safeguard sensitive information from external web search/.test(
        normalizedTitleEn,
      )) ||
    (titleJa === genericMeetingTitle &&
      /improved discovery of copilot connector sources/.test(
        normalizedTitleEn,
      )) ||
    (titleJa === genericMeetingTitle &&
      /ai-powered notes for in-person meetings with facilitator in teams rooms on (android|windows)/.test(
        normalizedTitleEn,
      )) ||
    (/improved request flows for apps and agents blocked by admins/.test(
      normalizedTitleEn,
    ) &&
      titleJa !==
        "管理者によってブロックされたアプリとエージェントのリクエスト フローの改善") ||
    (/adaptive card-based app .* copilot agent link unfurling in teams/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== `${productArea} でアプリ・エージェントのリンク展開を改善`) ||
    (/copilot chat can now better match search results from scanned pdfs? and from text inside images embedded in word, excel, and powerpoint/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== "Copilot Chat で PDF・画像内テキストの検索精度を向上") ||
    (titleJa === "Anthropic モデルのユーザー・グループ別有効化に対応" &&
      !/anthropic models/.test(normalizedTitleEn)) ||
    (/data lifecycle management.*insights and policy recommendations/.test(
      normalizedTitleEn,
    ) &&
      titleJa === "Microsoft Purview のセキュリティ・管理・分析機能を強化") ||
    (/rich entity representation.*connector.*search results?/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== "検索結果のコネクタのリッチ エンティティ表現に対応") ||
    (/people skills.*removal and deletion admin control/.test(
      normalizedTitleEn,
    ) &&
      titleJa !== "People Skills の削除管理コントロール") ||
    (/copilot chat in outlook expands to reason over inbox, calendar, and enterprise data/.test(
      normalizedTitleEn,
    ) &&
      titleJa !==
        "Outlook の Copilot Chat が受信トレイ、カレンダー、エンタープライズ データの推論に対応") ||
    (expectedCustomEngineEnv &&
      !String(titleJa).includes(expectedCustomEngineEnv))
  );
}

function shouldPreferKnownFallbackSummary(event) {
  const text =
    `${event.titleEn || event.title || ""}\n${event.summaryEn || event.summary || ""}`.toLowerCase();
  return (
    (event.sourceFamily === "Roadmap" &&
      (knownJapaneseRoadmapSummary(event) ||
        (/(?:\.\.\.|…)\s*$/.test(event.summaryEn || event.summary || "") &&
          /sql server support in microsoft copilot studio|use copilot chat after a call in queues app|intelligent call recaps in queues app/.test(
            text,
          )))) ||
    (event.sourceFamily === "Tech Community" &&
      /(?:are bigger agents better\? how to design agents that scale|paper: how utilizing the microsoft copilot harness in copilot studio enabled complex task execution)/.test(text))
  );
}

function refreshLocalizedFieldsFromCache(event, summaryCache) {
  const cached = summaryCache[event.id];
  if (!cached) {
    return event;
  }

  const hasTruncatedJapaneseTitle = /(?:\.\.\.|…)\s*$/.test(
    String(event.titleJa || ""),
  );
  if (
    cached.title === event.titleEn &&
    cached.titleJa &&
    hasTruncatedJapaneseTitle &&
    !shouldIgnoreCachedJapaneseTitle(
      cached.titleJa,
      event.titleEn,
      event.productArea,
    )
  ) {
    event.titleJa = cached.titleJa;
  }

  return event;
}

function preserveRoadmapStatusNotice(event) {
  if (event.sourceFamily !== "Roadmap" || !event.summaryJa) {
    return event;
  }
  const source = event.summaryEn || event.summary || "";
  let notice = "";
  if (/decision to cancel this planned release/i.test(source) &&
      !/中止|取りやめ/.test(event.summaryJa)) {
    notice = "なお、この提供計画は中止されました。";
  } else if (/this roadmap item is no longer accurate and will be removed from the roadmap/i.test(source) &&
      !/ロードマップ.*削除/.test(event.summaryJa)) {
    notice = "なお、このロードマップ項目は現状に即しておらず、ロードマップから削除される予定です。";
  }
  return notice ? { ...event, summaryJa: `${event.summaryJa} ${notice}` } : event;
}

// Blog feeds ship the whole article body, which often mentions retirement of
// unrelated features. Keep the Retirement stage only when the visible title or
// summary actually announces one; roadmap items keep their feed category.
function correctFalseRetirementStage(event) {
  const visibleText = `${event.titleEn || event.title || ""}\n${
    event.summaryEn || event.summary || ""
  }`;
  const isNewOneDrivePdfReview =
    event.sourceFamily === "Roadmap" &&
    /review pdfs using the copilot context menu on onedrive ios/i.test(
      visibleText,
    );
  if (
    event.releaseStage !== "Retirement" ||
    (event.sourceFamily === "Roadmap" && !isNewOneDrivePdfReview)
  ) {
    return event;
  }

  if (RETIREMENT_SIGNAL_PATTERN.test(visibleText)) {
    return event;
  }

  const corrected = { ...event, releaseStage: detectReleaseStage(visibleText) };
  if (isNewOneDrivePdfReview) {
    corrected.releaseStage = "Launched";
  }
  corrected.importanceScore = importanceScore(corrected);
  corrected.importanceReason = importanceReason(corrected, "ja");
  return corrected;
}

async function localizeJapaneseTitles(
  events,
  existingById,
  existingByLogicalKey,
  summaryCache,
  nowIso,
) {
  const pending = [];

  for (const event of events) {
    event.titleEn = normalizeWhitespace(event.titleEn || event.title || "");

    if (!event.titleEn) {
      event.titleJa = "";
      continue;
    }

    const existing = findExistingEvent(
      event,
      existingById,
      existingByLogicalKey,
    );
    const knownTitle = knownJapaneseRoadmapTitle(event);
    if (knownTitle) {
      event.titleJa = knownTitle;
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        { title: event.titleEn, titleJa: event.titleJa },
        nowIso,
      );
      continue;
    }

    if (existing?.titleJa && shouldPreservePastLocalization(existing, nowIso)) {
      event.titleJa = normalizeWhitespace(existing.titleJa);
      continue;
    }

    const existingTitleJa = cleanupJapaneseTitle(event.titleJa || event.titleEn);
    if (
      isUsableJapanese(existingTitleJa) &&
      !shouldIgnoreCachedJapaneseTitle(
        existingTitleJa,
        event.titleEn,
        event.productArea,
      )
    ) {
      event.titleJa = existingTitleJa;
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          title: event.titleEn,
          titleJa: event.titleJa,
        },
        nowIso,
      );
      continue;
    }

    const cached = summaryCache[event.id];
    const cleanedCachedTitleJa = cleanupJapaneseTitle(cached?.titleJa);
    if (
      cached &&
      cached.title === event.titleEn &&
      cached.titleJa &&
      cleanedCachedTitleJa &&
      !shouldIgnoreCachedJapaneseTitle(
        cleanedCachedTitleJa,
        event.titleEn,
        event.productArea,
      )
    ) {
      event.titleJa = cleanedCachedTitleJa;
      continue;
    }

    const cleanedExistingTitleJa = cleanupJapaneseTitle(existing?.titleJa);
    if (
      existing &&
      existing.titleEn === event.titleEn &&
      existing.titleJa &&
      cleanedExistingTitleJa &&
      !shouldIgnoreCachedJapaneseTitle(
        cleanedExistingTitleJa,
        event.titleEn,
        event.productArea,
      )
    ) {
      event.titleJa = cleanedExistingTitleJa;
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          title: event.titleEn,
          titleJa: event.titleJa,
        },
        nowIso,
      );
      continue;
    }

    pending.push(event);
  }

  pending.sort(
    (left, right) =>
      new Date(right.publishedAt || 0) - new Date(left.publishedAt || 0),
  );

  const translatable = pending.slice(0, MAX_TRANSLATED_TITLES_PER_RUN);
  const fallbackOnly = pending.slice(MAX_TRANSLATED_TITLES_PER_RUN);
  const batches = buildTranslationBatches(
    translatable,
    (event) => event.titleEn,
    MAX_TITLE_TRANSLATION_BATCH_CHARS,
    MAX_TITLE_TRANSLATION_BATCH_ITEMS,
  );

  for (const batch of batches) {
    const requestText = batch
      .map(
        (event, index) =>
          `${TITLE_TRANSLATION_MARKER_PREFIX}${index}]]]\n${event.titleEn}`,
      )
      .join("\n");

    try {
      const result = await translate(requestText, { to: "ja" });
      const translatedEntries = splitTranslatedBatch(result.text, batch);
      for (const entry of translatedEntries) {
        const translatedTitleJa =
          entry.text && entry.text !== entry.event.titleEn
            ? cleanupJapaneseTitle(fixupJapaneseText(excerptText(entry.text, 96)))
            : "";
        entry.event.titleJa =
          translatedTitleJa &&
          !shouldIgnoreCachedJapaneseTitle(
            translatedTitleJa,
            entry.event.titleEn,
            entry.event.productArea,
          )
            ? translatedTitleJa
            : buildJapaneseFallbackTitle(entry.event);
        updateSummaryCacheEntry(
          summaryCache,
          entry.event.id,
          {
            title: entry.event.titleEn,
            titleJa: entry.event.titleJa,
          },
          nowIso,
        );
      }
    } catch {
      for (const event of batch) {
        event.titleJa = buildJapaneseFallbackTitle(event);
        updateSummaryCacheEntry(
          summaryCache,
          event.id,
          {
            title: event.titleEn,
            titleJa: event.titleJa,
          },
          nowIso,
        );
      }
    }
  }

  for (const event of fallbackOnly) {
    event.titleJa = buildJapaneseFallbackTitle(event);
    updateSummaryCacheEntry(
      summaryCache,
      event.id,
      {
        title: event.titleEn,
        titleJa: event.titleJa,
      },
      nowIso,
    );
  }

  for (const event of pending) {
    if (!event.titleJa) {
      event.titleJa = buildJapaneseFallbackTitle(event);
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          title: event.titleEn,
          titleJa: event.titleJa,
        },
        nowIso,
      );
    }
  }

  return events;
}

async function localizeJapaneseSummaries(
  source,
  events,
  existingById,
  existingByLogicalKey,
  summaryCache,
  nowIso,
) {
  const pending = [];

  for (const event of events) {
    event.summaryEn = normalizeWhitespace(
      event.summaryEn || event.summary || "",
    );
    event.sourceFamily = event.sourceFamily || source.sourceFamily || "Other";
    event.productArea = event.productArea || source.productArea;

    if (!event.summaryEn) {
      event.summaryJa = "";
      continue;
    }

    const existing = findExistingEvent(
      event,
      existingById,
      existingByLogicalKey,
    );
    if (shouldPreferKnownFallbackSummary(event)) {
      event.summaryJa = buildJapaneseFallbackSummary(event);
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          summary: event.summaryEn,
          summaryJa: event.summaryJa,
        },
        nowIso,
      );
      continue;
    }

    if (
      existing?.summaryJa &&
      shouldPreservePastLocalization(existing, nowIso)
    ) {
      event.summaryJa = fixupJapaneseText(normalizeWhitespace(existing.summaryJa));
      continue;
    }

    if (
      isUsableJapanese(event.summaryJa || event.summaryEn) &&
      !shouldIgnoreCachedJapaneseSummary(source, event.summaryJa)
    ) {
      event.summaryJa = fixupJapaneseText(
        normalizeWhitespace(event.summaryJa || event.summaryEn),
      );
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          summary: event.summaryEn,
          summaryJa: event.summaryJa,
        },
        nowIso,
      );
      continue;
    }

    const cached = summaryCache[event.id];
    if (
      cached &&
      isSameSourceText(cached.summary, event.summaryEn) &&
      cached.summaryJa &&
      !shouldIgnoreCachedJapaneseSummary(source, cached.summaryJa)
    ) {
      event.summaryJa = fixupJapaneseText(normalizeWhitespace(cached.summaryJa));
      continue;
    }

    if (
      existing &&
      existing.summary === event.summary &&
      existing.summaryJa &&
      existing.summaryJa !== (existing.summaryEn || existing.summary) &&
      !shouldIgnoreCachedJapaneseSummary(source, existing.summaryJa)
    ) {
      event.summaryJa = fixupJapaneseText(normalizeWhitespace(existing.summaryJa));
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          summary: event.summaryEn,
          summaryJa: event.summaryJa,
        },
        nowIso,
      );
      continue;
    }

    pending.push(event);
  }

  pending.sort(
    (left, right) =>
      new Date(right.publishedAt || 0) - new Date(left.publishedAt || 0),
  );

  const translatable = pending.slice(0, MAX_TRANSLATED_SUMMARIES_PER_RUN);
  const fallbackOnly = pending.slice(MAX_TRANSLATED_SUMMARIES_PER_RUN);
  const batches = buildTranslationBatches(
    translatable,
    (event) => event.summaryEn,
    MAX_TRANSLATION_BATCH_CHARS,
    MAX_TRANSLATION_BATCH_ITEMS,
  );

  for (const batch of batches) {
    const requestText = batch
      .map(
        (event, index) =>
          `${TRANSLATION_MARKER_PREFIX}${index}]]]\n${event.summaryEn}`,
      )
      .join("\n");

    try {
      const result = await translate(requestText, { to: "ja" });
      const translatedEntries = splitTranslatedBatch(result.text, batch);
      for (const entry of translatedEntries) {
        const translatedSummaryJa =
          entry.text && entry.text !== entry.event.summaryEn
            ? fixupJapaneseText(excerptText(entry.text, 280))
            : "";
        entry.event.summaryJa =
          translatedSummaryJa &&
          !shouldIgnoreCachedJapaneseSummary(source, translatedSummaryJa)
            ? translatedSummaryJa
            : buildJapaneseFallbackSummary(entry.event);
        updateSummaryCacheEntry(
          summaryCache,
          entry.event.id,
          {
            summary: entry.event.summaryEn,
            summaryJa: entry.event.summaryJa,
          },
          nowIso,
        );
      }
    } catch {
      for (const event of batch) {
        event.summaryJa = buildJapaneseFallbackSummary(event);
        updateSummaryCacheEntry(
          summaryCache,
          event.id,
          {
            summary: event.summaryEn,
            summaryJa: event.summaryJa,
          },
          nowIso,
        );
      }
    }
  }

  for (const event of fallbackOnly) {
    event.summaryJa = buildJapaneseFallbackSummary(event);
    updateSummaryCacheEntry(
      summaryCache,
      event.id,
      {
        summary: event.summaryEn,
        summaryJa: event.summaryJa,
      },
      nowIso,
    );
  }

  for (const event of pending) {
    if (!event.summaryJa) {
      event.summaryJa = buildJapaneseFallbackSummary(event);
      updateSummaryCacheEntry(
        summaryCache,
        event.id,
        {
          summary: event.summaryEn,
          summaryJa: event.summaryJa,
        },
        nowIso,
      );
    }
  }

  return events;
}

function rootElement($) {
  const main = $("main").first();
  return main.length ? main : $("body").first();
}

function parseUsDateHeading(text) {
  if (
    !/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}$/i.test(
      text,
    )
  ) {
    return null;
  }

  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function parseMonthHeading(text) {
  if (
    !/^(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}$/i.test(
      text,
    )
  ) {
    return null;
  }

  const date = new Date(`${text} 1`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extractRoadmapIds(rawText, links) {
  const ids = new Set();

  for (const href of links) {
    const match = href.match(/[?&]id=(\d+)|searchterms=(\d+)/i);
    if (match?.[1] || match?.[2]) {
      ids.add(match[1] ?? match[2]);
    }
  }

  const inlineMatch = rawText.match(/Roadmap ID(?:s)?:\s*([\d,\s]+)/i);
  if (inlineMatch?.[1]) {
    for (const candidate of inlineMatch[1].split(/[,\s]+/)) {
      if (/^\d+$/.test(candidate)) {
        ids.add(candidate);
      }
    }
  }

  return [...ids];
}

function firstUsefulLink(baseUrl, links, fallbackAnchor) {
  const resolved = links
    .map((href) => {
      try {
        return new URL(href, baseUrl).toString();
      } catch {
        return "";
      }
    })
    .filter(Boolean);

  const firstNonRoadmap = resolved.find(
    (href) => !/microsoft-365\/roadmap/i.test(href),
  );
  return firstNonRoadmap || fallbackAnchor || baseUrl;
}

function splitLeadText(rawText, title) {
  const lines = rawText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  let text = lines.slice(1).join(" ").trim() || rawText;
  if (text.startsWith(title)) {
    text = text.slice(title.length).trim();
  }

  text = text
    .split(
      /Roadmap ID(?:s)?:|Details:|What changed:|Why this matters:|Why:|Try this:|Additional resources:/i,
    )[0]
    .trim();

  return excerptText(text || rawText, 280);
}

function topLevelListItem($, element) {
  return $(element).parents("li").length === 0;
}

function extractM365ReleaseNotes(source, html) {
  const $ = cheerio.load(html);
  const main = rootElement($);
  const events = [];
  let currentDate = null;
  let currentSection = source.productArea;

  main.find("h2, h3, li").each((_, element) => {
    const tag = String(element.tagName ?? "").toLowerCase();
    const text = normalizeWhitespace($(element).text());
    if (!text) {
      return;
    }

    if (tag === "h2") {
      currentDate = parseUsDateHeading(text);
      return;
    }

    if (tag === "h3") {
      currentSection = text;
      return;
    }

    if (tag !== "li" || !currentDate || !topLevelListItem($, element)) {
      return;
    }

    const rawText = normalizeWhitespace($(element).text());
    const title = rawText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)[0];

    if (!title || title.length < 6) {
      return;
    }

    const links = $(element)
      .find("a[href]")
      .map((__, anchor) => $(anchor).attr("href"))
      .get()
      .filter(Boolean);
    const anchorUrl = `${source.url}#${slugify(toDateOnly(currentDate))}`;
    const event = {
      id: buildEventId(source.id, title, currentDate, currentSection),
      title,
      summary: splitLeadText(rawText, title),
      summaryEn: splitLeadText(rawText, title),
      summaryJa: splitLeadText(rawText, title),
      url: firstUsefulLink(source.url, links, anchorUrl),
      documentCandidates: extractDocumentLinks($.html(element), source.url),
      publishedAt: currentDate,
      productArea: source.productArea,
      section: currentSection,
      roadmapIds: extractRoadmapIds(rawText, links),
      releaseStage: detectReleaseStage(rawText),
      tags: [currentSection].filter(Boolean),
    };
    events.push(event);
  });

  return events;
}

function extractCopilotStudioWhatsNew(source, html) {
  const $ = cheerio.load(html);
  const main = rootElement($);
  const events = [];
  let currentMonth = null;

  main.find("h3, li").each((_, element) => {
    const tag = String(element.tagName ?? "").toLowerCase();
    const text = normalizeWhitespace($(element).text());
    if (!text) {
      return;
    }

    if (tag === "h3") {
      currentMonth = parseMonthHeading(text);
      return;
    }

    if (tag !== "li" || !currentMonth || !topLevelListItem($, element)) {
      return;
    }

    const rawText = normalizeWhitespace($(element).text());
    const tentativeTitle =
      rawText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)[0] || rawText.split(/\.(?=\s+[A-Z(])|:\s+/)[0].trim();
    const title = excerptText(tentativeTitle || rawText, 120);
    if (
      !title ||
      title.length < 6 ||
      /^Last updated on$/i.test(title) ||
      /^\d{4}-\d{2}-\d{2}$/.test(rawText)
    ) {
      return;
    }

    const links = $(element)
      .find("a[href]")
      .map((__, anchor) => $(anchor).attr("href"))
      .get()
      .filter(Boolean);

    const event = {
      id: buildEventId(source.id, title, currentMonth, title),
      title,
      summary: splitLeadText(rawText, title),
      summaryEn: splitLeadText(rawText, title),
      summaryJa: splitLeadText(rawText, title),
      url: firstUsefulLink(source.url, links, `${source.url}#${slugify(text)}`),
      documentCandidates: extractDocumentLinks($.html(element), source.url),
      publishedAt: currentMonth,
      productArea: source.productArea,
      section: source.productArea,
      roadmapIds: [],
      releaseStage: detectReleaseStage(rawText),
      tags: [source.productArea],
    };
    events.push(event);
  });

  return events;
}

function extractLastUpdated(text) {
  const normalized = normalizeWhitespace(text);
  const learnMatch = normalized.match(
    /Last updated on\s+(\d{2})\/(\d{2})\/(\d{4})/i,
  );
  if (learnMatch) {
    const date = new Date(
      `${learnMatch[3]}-${learnMatch[1]}-${learnMatch[2]}T00:00:00Z`,
    );
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const monthMatch = normalized.match(
    /Updated\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})/i,
  );
  if (monthMatch) {
    const date = new Date(monthMatch[1]);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  return null;
}

function parseRssFeed(source, xmlText) {
  const parsed = xmlParser.parse(xmlText);
  const items = toArray(parsed?.rss?.channel?.item);

  return items
    .map((item) => {
      const rawSummary = readXmlText(
        item.description || item["content:encoded"] || "",
      );
      const title = normalizeWhitespace(readXmlText(item.title));
      const summary = excerptText(stripHtmlText(rawSummary), 280);
      const categories = toArray(item.category)
        .map((category) => normalizeWhitespace(readXmlText(category)))
        .filter(Boolean);
      return {
        id: buildEventId(
          source.id,
          title,
          item.pubDate || item.isoDate || source.id,
          readXmlText(item.guid) || readXmlText(item.link),
        ),
        title,
        summary,
        summaryEn: summary,
        summaryJa: summary,
        url: normalizeWhitespace(readXmlText(item.link)),
        documentCandidates: extractDocumentLinks(
          decodeHtmlEntities(`${readXmlText(item.description || "")}\n${readXmlText(item["content:encoded"] || "")}`),
          normalizeWhitespace(readXmlText(item.link)) || source.url,
        ),
        publishedAt: new Date(
          item.pubDate || item.isoDate || Date.now(),
        ).toISOString(),
        productArea: source.productArea,
        section: source.productArea,
        roadmapIds: [],
        releaseStage: detectReleaseStage(
          `${title}\n${summary}\n${categories.join(" ")}`,
        ),
        tags: [...new Set([source.productArea, ...categories])],
        categories,
      };
    })
    .filter((entry) => entry.title && entry.url)
    .filter((entry) => matchesKeywords(source, entry))
    .slice(0, source.maxItems ?? items.length);
}

function extractSinglePageUpdate(source, html, nowIso) {
  const $ = cheerio.load(html);
  const main = rootElement($);
  const title =
    normalizeWhitespace(main.find("h1").first().text()) || source.name;
  const paragraphs = main
    .find("p")
    .map((_, element) => normalizeWhitespace($(element).text()))
    .get()
    .filter(
      (value) =>
        value &&
        !/^Last updated on/i.test(value) &&
        value.length > 40 &&
        value !== "Note",
    );
  const summary = excerptText(
    paragraphs[0] || normalizeWhitespace(main.text()),
    280,
  );
  const publishedAt = extractLastUpdated(main.text()) || nowIso;
  return [
    {
      id: buildEventId(
        source.id,
        source.updateTitle || `${title} updated`,
        publishedAt,
      ),
      title: source.updateTitle || `${title} updated`,
      summary,
      summaryEn: summary,
      summaryJa: summary,
      url: source.url,
      publishedAt,
      productArea: source.productArea,
      section: source.productArea,
      roadmapIds: [],
      releaseStage: detectReleaseStage(summary),
      tags: [source.productArea],
    },
  ];
}

export function parseSource(source, html, nowIso) {
  switch (source.kind) {
    case "m365_release_notes":
      return extractM365ReleaseNotes(source, html);
    case "copilot_studio_whats_new":
      return extractCopilotStudioWhatsNew(source, html);
    case "m365_roadmap_rss":
      return parseRoadmapRssFeed(source, html);
    case "rss_feed":
      return parseRssFeed(source, html);
    case "single_page_update":
      return extractSinglePageUpdate(source, html, nowIso);
    default:
      throw new Error(`Unsupported source kind: ${source.kind}`);
  }
}

function normalizeEvent(source, event, existingEvent, nowIso) {
  const roleTags = detectAudienceTags(
    event.title,
    event.summary,
    event.productArea || source.productArea,
  );
  const cleanTitle = cleanupRoadmapTitle(
    normalizeWhitespace(event.title || ""),
  );
  const cleanTitleEn = cleanupRoadmapTitle(
    normalizeWhitespace(event.titleEn || event.title || ""),
  );
  const normalized = {
    id: event.id,
    sourceId: source.id,
    sourceName: source.name,
    sourceFamily: source.sourceFamily || "Other",
    productArea: event.productArea || source.productArea,
    section: event.section || source.productArea,
    title: cleanTitle,
    titleJa: fixupJapaneseText(event.titleJa || cleanTitle),
    titleEn: cleanTitleEn,
    summary: event.summary,
    summaryJa: fixupJapaneseText(event.summaryJa || event.summary),
    summaryEn: event.summaryEn || event.summary,
    url: event.url || source.url,
    ...(existingEvent?.relatedDocuments ? { relatedDocuments: existingEvent.relatedDocuments } : {}),
    publishedAt: stablePublishedAt(
      event.publishedAt || existingEvent?.publishedAt,
      nowIso,
    ),
    capturedAt: existingEvent?.capturedAt || nowIso,
    sourceLastSeen: existingEvent?.sourceLastSeen || nowIso,
    roadmapIds: event.roadmapIds || [],
    releaseStage:
      event.releaseStage ||
      detectReleaseStage(`${event.title}\n${event.summary}`),
    roleTags,
    tags: [...new Set([...(event.tags || []), ...roleTags])],
  };

  normalized.importanceScore = importanceScore(normalized);
  normalized.importanceReason = importanceReason(normalized, "ja");
  if (!normalized.summaryJa || normalized.summaryJa === normalized.summaryEn) {
    normalized.summaryJa = buildJapaneseFallbackSummary(normalized);
  }
  return normalized;
}

function isInvalidPersistedEvent(event) {
  const titleEn = String(event?.titleEn || event?.title || "").trim();
  const summaryEn = String(event?.summaryEn || event?.summary || "").trim();

  if (/^Last updated on$/i.test(titleEn)) {
    return true;
  }

  if (
    /^\d{4}-\d{2}-\d{2}$/.test(summaryEn) &&
    /^Last updated on$/i.test(titleEn)
  ) {
    return true;
  }

  return false;
}

function logicalEventKey(event) {
  const sourceId = String(event.sourceId || "")
    .trim()
    .toLowerCase();
  const url = String(event.url || "")
    .trim()
    .toLowerCase();
  const title = String(event.titleEn || event.title || "")
    .trim()
    .toLowerCase();

  // Tech Community RSS items have stable per-article URLs. If an older run saved
  // the same article under a neighboring Tokyo date, use URL + title as the
  // logical identity so later runs collapse the duplicate.
  if (sourceId.endsWith("-blog") && url.includes("/ba-p/")) {
    return [sourceId, url, title].join("\n");
  }

  return [
    sourceId,
    url,
    title,
    tokyoDateOnly(event.publishedAt || event.capturedAt || Date.now()),
  ].join("\n");
}

function logicalEventScore(event) {
  const publishedAt = safeDate(event.publishedAt).getTime();
  const summaryLength = String(event.summaryJa || event.summary || "").length;
  const japaneseScore = isLikelyJapanese(event.titleJa) ? 1000 : 0;
  const importance = Number(event.importanceScore ?? 0) * 100;
  return (
    japaneseScore + importance + summaryLength + publishedAt / 1_000_000_000_000
  );
}

function dedupeLogicalEvents(events) {
  const map = new Map();

  for (const event of events) {
    const key = logicalEventKey(event);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, event);
      continue;
    }

    const replacement =
      logicalEventScore(event) >= logicalEventScore(existing)
        ? {
            ...existing,
            ...event,
            id: existing.id,
            capturedAt: existing.capturedAt ?? event.capturedAt,
          }
        : {
            ...event,
            ...existing,
            sourceLastSeen: event.sourceLastSeen ?? existing.sourceLastSeen,
          };
    map.set(key, replacement);
  }

  return [...map.values()];
}

function groupEventsByDate(events) {
  const groups = new Map();
  for (const event of events) {
    const key = toDateOnly(event.publishedAt);
    if (!groups.has(key)) {
      groups.set(key, []);
    }

    groups.get(key).push(event);
  }

  return groups;
}

async function main() {
  const nowIso = new Date().toISOString();
  const sources = await readJson(sourcesFile, []);
  const summaryCache = await readJson(summaryCacheFile, {});
  const relatedDocuments = await readJson(relatedDocumentsFile, {});
  validateDocumentCache(relatedDocuments);
  const documentCandidates = new Map();
  const existingState = await readJson(stateFile, null);
  const existingRunSummary = await readJson(runSummaryFile, null);
  const existingEvents = (await readExistingEvents()).filter(
    (event) => !isInvalidPersistedEvent(event),
  );
  const existingLogicalKeys = new Set(existingEvents.map(logicalEventKey));
  const existingById = new Map(
    existingEvents.map((event) => [event.id, event]),
  );
  const existingByLogicalKey = new Map(
    existingEvents.map((event) => [logicalEventKey(event), event]),
  );
  const mergedById = new Map(existingEvents.map((event) => [event.id, event]));
  const errors = [];
  const sourceStatuses = [];

  for (const source of sources) {
    try {
      let mrcResult = null;
      let sourceEvents;
      if (source.kind === "m365_roadmap_mrc") {
        mrcResult = await collectMrcRoadmaps(source, existingEvents);
        sourceEvents = mrcResult.events;
      } else {
        const html = await fetchText(source.url);
        sourceEvents = parseSource(source, html, nowIso);
      }
      sourceEvents = sourceEvents.map((event) => ({
        ...event,
        sourceId: source.id,
        sourceName: source.name,
        sourceFamily: source.sourceFamily || "Other",
      }));
      sourceStatuses.push({
        sourceId: source.id,
        status: mrcResult && !mrcResult.complete ? "partial" : sourceEvents.length > 0 ? "complete" : "empty",
        parsedCount: sourceEvents.length,
        ...(mrcResult ? { totalCount: mrcResult.totalCount } : {}),
      });
      const localizedEvents = await localizeJapaneseTitles(
        sourceEvents,
        existingById,
        existingByLogicalKey,
        summaryCache,
        nowIso,
      );
      const parsedEvents = await localizeJapaneseSummaries(
        source,
        localizedEvents,
        existingById,
        existingByLogicalKey,
        summaryCache,
        nowIso,
      );

      for (const parsedEvent of parsedEvents) {
        const previous = findExistingEvent(
          parsedEvent,
          existingById,
          existingByLogicalKey,
        );
        const normalized = normalizeEvent(
          source,
          parsedEvent,
          previous,
          nowIso,
        );

        if (isInvalidPersistedEvent(normalized)) {
          continue;
        }

        mergedById.set(normalized.id, normalized);
        documentCandidates.set(normalized.id, parsedEvent.documentCandidates || []);
      }
    } catch (error) {
      sourceStatuses.push({ sourceId: source.id, status: "failed", parsedCount: 0 });
      errors.push({
        sourceId: source.id,
        sourceName: source.name,
        message: error.message,
      });
    }
  }

  const collectedEvents = dedupeLogicalEvents(dedupeEvents([...mergedById.values()])).map(
    (event) =>
      preserveRoadmapStatusNotice(correctFalseRetirementStage(
        refreshLocalizedFieldsFromCache(event, summaryCache),
      )),
  );
  if (process.env.DIGEST_DOCUMENT_ENRICHMENT !== "0") {
    await enrichDocumentCache(collectedEvents, relatedDocuments, {
      candidates: documentCandidates,
    });
    await enrichLearnDocuments(collectedEvents.map((event) => withPublicationSource(event, sources)), relatedDocuments);
  }
  validateDocumentCache(relatedDocuments);
  const allEvents = collectedEvents.map((event) => withRelatedDocuments(event, relatedDocuments));
  const newEventCount = allEvents.filter(
    (event) => !existingLogicalKeys.has(logicalEventKey(event)),
  ).length;
  const groupedEvents = groupEventsByDate(allEvents);
  const groupedDateKeys = new Set(groupedEvents.keys());

  await fs.mkdir(eventsDir, { recursive: true });
  await fs.mkdir(summariesDir, { recursive: true });
  await removeStaleGeneratedFiles(eventsDir, ".json", groupedDateKeys);
  await removeStaleGeneratedFiles(summariesDir, ".md", groupedDateKeys);

  for (const [date, events] of groupedEvents) {
    const sortedEvents = events.sort((left, right) => {
      const importanceDiff =
        (right.importanceScore ?? 0) - (left.importanceScore ?? 0);
      if (importanceDiff !== 0) {
        return importanceDiff;
      }

      return left.title.localeCompare(right.title);
    });

    const logPath = path.join(eventsDir, `${date}.json`);
    const existingLog = await readJson(logPath, null);
    const sameEvents = hasSameEventContent(existingLog?.events ?? [], sortedEvents);
    // When events are otherwise unchanged, still apply text fixups so that
    // translation-quality improvements (e.g. を接地する→をグラウンディングする)
    // are reflected in the persisted events and markdown even on re-runs.
    const localizedById = new Map(sortedEvents.map((evt) => [evt.id, evt]));
    const fixedExistingEvents = (existingLog?.events ?? []).map((evt) => {
      const latestLocalized = localizedById.get(evt.id);
      const fixedTitleJa = fixupJapaneseText(evt.titleJa || "");
      const latestTitleEn = latestLocalized?.titleEn || evt.titleEn || evt.title;
      const latestTitleJaFixed = latestLocalized?.titleJa
        ? fixupJapaneseText(latestLocalized.titleJa)
        : "";
      const refreshTitleFromLatest =
        !!latestTitleJaFixed &&
        (/(?:\.\.\.|…)\s*$/.test(fixedTitleJa) ||
          shouldIgnoreCachedJapaneseTitle(
            fixedTitleJa,
            latestTitleEn,
            evt.productArea || latestLocalized.productArea || "",
          ) ||
          // Also refresh when the latest has a different, better title so that
          // cache quality improvements are picked up on subsequent runs.
          (latestTitleJaFixed !== fixedTitleJa &&
            !shouldIgnoreCachedJapaneseTitle(
              latestTitleJaFixed,
              latestTitleEn,
              evt.productArea || latestLocalized.productArea || "",
            )));
      const fixedSummaryJa = fixupJapaneseText(evt.summaryJa || "");
      const latestSummaryJa = latestLocalized?.summaryJa
        ? fixupJapaneseText(latestLocalized.summaryJa)
        : "";
      const refreshSummaryFromLatest =
        !!latestSummaryJa &&
        (shouldIgnoreCachedJapaneseSummary(
          { sourceFamily: evt.sourceFamily || "" },
          fixedSummaryJa,
        ) || latestSummaryJa !== fixedSummaryJa) &&
        !shouldIgnoreCachedJapaneseSummary(
          { sourceFamily: evt.sourceFamily || "" },
          latestSummaryJa,
        );
      return {
        ...evt,
        titleJa: refreshTitleFromLatest
          ? latestTitleJaFixed
          : fixedTitleJa,
        summaryJa: refreshSummaryFromLatest ? latestSummaryJa : fixedSummaryJa,
      };
    });
    const nextLog = {
      date,
      generatedAt: sameEvents ? existingLog?.generatedAt || nowIso : nowIso,
      events: sameEvents ? fixedExistingEvents : sortedEvents,
    };
    const markdown = buildDailyMarkdown(
      date,
      sameEvents ? fixedExistingEvents : sortedEvents,
    );

    await writeJson(logPath, nextLog);
    await writeTextFile(path.join(summariesDir, `${date}.md`), markdown);
  }

  const documentSummary = {
    verifiedCount: Object.values(relatedDocuments).filter((record) => record.status === "verified").length,
    notFoundCount: Object.values(relatedDocuments).filter((record) => record.status === "not-found").length,
    errorCount: Object.values(relatedDocuments).filter((record) => record.error).length,
    warnings: Object.entries(relatedDocuments)
      .filter(([, record]) => record.error)
      .map(([id, record]) => ({ id, message: record.error })),
  };
  const coverage = summarizeCoverage(sourceStatuses);
  const stateUnchanged =
    newEventCount === 0 &&
    errors.length === 0 &&
    existingState?.totalEvents === allEvents.length &&
    JSON.stringify(existingState?.sources ?? []) ===
      JSON.stringify(sources.map((source) => source.id));

  const summaryUnchanged =
    newEventCount === 0 &&
    errors.length === 0 &&
    existingRunSummary?.totalEvents === allEvents.length &&
    existingRunSummary?.sourceCount === sources.length &&
    Number(existingRunSummary?.newEventCount ?? -1) === 0 &&
    Number(existingRunSummary?.errorCount ?? -1) === 0 &&
    coverageStatusKey(existingRunSummary?.coverage) === coverageStatusKey(coverage) &&
    JSON.stringify(existingRunSummary?.relatedDocuments || {}) === JSON.stringify(documentSummary);

  const nextState = {
    lastRunAt: stateUnchanged ? existingState?.lastRunAt || nowIso : nowIso,
    lastCheckedAt: stateUnchanged
      ? stableDailyHeartbeat(
          existingState?.lastCheckedAt || existingState?.lastRunAt,
          nowIso,
        )
      : nowIso,
    totalEvents: allEvents.length,
    sources: sources.map((source) => source.id),
  };

  const nextRunSummary = {
    generatedAt: summaryUnchanged
      ? existingRunSummary?.generatedAt || nowIso
      : nowIso,
    lastCheckedAt: summaryUnchanged
      ? stableDailyHeartbeat(
          existingRunSummary?.lastCheckedAt || existingRunSummary?.generatedAt,
          nowIso,
        )
      : nowIso,
    sourceCount: sources.length,
    totalEvents: allEvents.length,
    newEventCount,
    errorCount: errors.length,
    errors,
    coverage,
    relatedDocuments: documentSummary,
  };

  await writeJson(stateFile, nextState);
  await writeJson(runSummaryFile, nextRunSummary);

  await writeJson(summaryCacheFile, summaryCache);
  await writeJson(relatedDocumentsFile, relatedDocuments);

  console.log(
    JSON.stringify(
      {
        generatedAt: nowIso,
        sourceCount: sources.length,
        totalEvents: allEvents.length,
        newEventCount,
        errorCount: errors.length,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
