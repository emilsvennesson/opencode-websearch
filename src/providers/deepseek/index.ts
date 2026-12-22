import { WebSearch } from "@opencode/plugin";

import {
  MAX_RESPONSE_TOKENS,
  SEARCH_SYSTEM_PROMPT,
  buildSearchInput,
  normalizeResults,
  parseSearchResults,
} from "../shared/search.js";
import { SearchConfig } from "../../types.js";
import { createOpenAICompatibleClient, searchWithResponses } from "../shared/openai-compatible.js";
import { throwResponseError } from "../shared/errors.js";

// ── Types ──────────────────────────────────────────────────────────────

interface DeepSeekSearchResult {
  date?: unknown;
  snippet?: unknown;
  summary?: unknown;
  title?: unknown;
  url?: unknown;
}

interface DeepSeekSearchResponse {
  results?: DeepSeekSearchResult[];
}

interface DeepSeekChatResponse {
  choices?: { message?: { content?: unknown } }[];
}

type NativeSearch = (
  config: SearchConfig,
  query: string,
  signal: AbortSignal,
) => Promise<readonly WebSearch.Result[]>;

// ── Constants ──────────────────────────────────────────────────────────

const DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com";
const DEEPSEEK_FLASH_MODEL = "deepseek-flash";
const DEEPSEEK_PRO_MODEL = "deepseek-v4-pro";
const FIRST_CHOICE = 0;
const MAX_QUERY_LENGTH = 128;
const QUERY_START = 0;
const RESULT_COUNT = 10;

/** Server-side tools executed by DeepSeek inside the model turn. */
const DEEPSEEK_NATIVE_TOOLS = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];

// ── Helpers ────────────────────────────────────────────────────────────

/** The API rejects queries longer than 128 Unicode characters. */
const truncateQuery = (query: string): string =>
  [...query.trim()].slice(QUERY_START, MAX_QUERY_LENGTH).join("");

const apiBase = (baseURL: string | undefined): string =>
  (baseURL ?? DEEPSEEK_DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/, "");

const searchURL = (baseURL: string | undefined): string => `${apiBase(baseURL)}/v1/tools/search`;

const chatURL = (baseURL: string | undefined): string => `${apiBase(baseURL)}/chat/completions`;

const requestHeaders = (config: SearchConfig): Record<string, string> => ({
  Authorization: `Bearer ${config.apiKey}`,
  "Content-Type": "application/json",
});

/** Prefer the model-oriented long summary; fall back to the short snippet. */
const toResultShape = (result: DeepSeekSearchResult): Record<string, unknown> => ({
  content: typeof result.summary === "string" && result.summary ? result.summary : result.snippet,
  time: { published: result.date },
  title: result.title,
  url: result.url,
});

// ── Execution ──────────────────────────────────────────────────────────

/** Search with DeepSeek's Search API. */
const searchApi = async (
  config: SearchConfig,
  query: string,
  signal: AbortSignal,
): Promise<readonly WebSearch.Result[]> => {
  const response = await fetch(searchURL(config.baseURL), {
    body: JSON.stringify({ count: RESULT_COUNT, query: truncateQuery(query) }),
    headers: requestHeaders(config),
    method: "POST",
    signal,
  });
  if (!response.ok) {
    return throwResponseError(response);
  }

  const body = (await response.json()) as DeepSeekSearchResponse;
  return normalizeResults((body.results ?? []).map(toResultShape));
};

/** Search with DeepSeek Flash's model-native server tools on Chat Completions. */
const searchFlashNative: NativeSearch = async (config, query, signal) => {
  const response = await fetch(chatURL(config.baseURL), {
    body: JSON.stringify({
      max_tokens: MAX_RESPONSE_TOKENS,
      messages: [
        { content: SEARCH_SYSTEM_PROMPT, role: "system" },
        { content: buildSearchInput(query), role: "user" },
      ],
      model: config.model,
      tools: DEEPSEEK_NATIVE_TOOLS,
    }),
    headers: requestHeaders(config),
    method: "POST",
    signal,
  });
  if (!response.ok) {
    return throwResponseError(response);
  }

  const body = (await response.json()) as DeepSeekChatResponse;
  const content = body.choices?.[FIRST_CHOICE]?.message?.content;
  return parseSearchResults(typeof content === "string" ? content : "");
};

/** Search with DeepSeek Pro's model-native `web_search` tool on the Responses API. */
const searchProNative: NativeSearch = async (config, query, signal) => {
  const normalized = { ...config, baseURL: apiBase(config.baseURL) };
  const client = createOpenAICompatibleClient(normalized);
  return parseSearchResults(await searchWithResponses(client, normalized, query, signal));
};

const NATIVE_SEARCHERS = new Map<string, NativeSearch>([
  [DEEPSEEK_FLASH_MODEL, searchFlashNative],
  [DEEPSEEK_PRO_MODEL, searchProNative],
]);

/** Use native search for supported models, falling back to the Search API on failure. */
const executeSearch = async (
  config: SearchConfig,
  query: string,
  signal: AbortSignal,
): Promise<readonly WebSearch.Result[]> => {
  const native = NATIVE_SEARCHERS.get(config.model);
  if (native) {
    try {
      return await native(config, query, signal);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      // Fall through to the Search API so searches still work when native tools fail.
    }
  }

  return searchApi(config, query, signal);
};

export { executeSearch };
