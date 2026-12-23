import { WebSearch } from "@opencode/plugin";

import { SEARCH_SYSTEM_PROMPT, buildSearchInput, normalizeResults } from "../shared/search.js";
import { SearchConfig } from "../../types.js";
import { throwResponseError } from "../shared/errors.js";

// ── Types ──────────────────────────────────────────────────────────────

interface GeminiCandidate {
  content?: { parts?: { text?: unknown }[] };
  groundingMetadata?: GeminiGroundingMetadata;
}

interface GeminiGroundingChunk {
  web?: { title?: unknown; uri?: unknown };
}

interface GeminiGroundingSupport {
  groundingChunkIndices?: unknown[];
  segment?: { text?: unknown };
}

interface GeminiGroundingMetadata {
  groundingChunks?: GeminiGroundingChunk[];
  groundingSupports?: GeminiGroundingSupport[];
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
}

// ── Constants ──────────────────────────────────────────────────────────

const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const FIRST_CANDIDATE = 0;
const NO_PARTS = 0;

// ── Helpers ────────────────────────────────────────────────────────────

const searchURL = (baseURL: string | undefined, model: string): string =>
  `${(baseURL ?? GEMINI_DEFAULT_BASE_URL).replace(/\/+$/, "").replace(/\/v1$/, "")}/models/${model}:generateContent`;

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const chunkIndices = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((item): item is number => Number.isInteger(item)) : [];

const answerText = (candidate: GeminiCandidate | undefined): string | undefined => {
  const parts = (candidate?.content?.parts ?? [])
    .map((part) => part.text)
    .filter((text): text is string => typeof text === "string" && text.trim() !== "");
  return parts.length > NO_PARTS ? parts.join("\n\n") : undefined;
};

/** Collect support text per chunk index so each source carries what the model cited it for. */
const contentByChunkIndex = (supports: GeminiGroundingSupport[]): Map<number, string[]> => {
  const contentByChunk = new Map<number, string[]>();
  for (const support of supports) {
    const text = textOf(support.segment?.text);
    if (!text) {
      continue;
    }
    for (const index of chunkIndices(support.groundingChunkIndices)) {
      const texts = contentByChunk.get(index) ?? [];
      texts.push(text);
      contentByChunk.set(index, texts);
    }
  }
  return contentByChunk;
};

/**
 * Grounding chunks carry source URLs. Supports tie model text to chunk indices;
 * when no support references a chunk, fall back to the model's answer so the agent
 * still receives what the search found.
 */
const toResults = (candidate: GeminiCandidate | undefined): Record<string, unknown>[] => {
  const metadata = candidate?.groundingMetadata;
  const contentByChunk = contentByChunkIndex(metadata?.groundingSupports ?? []);
  const fallbackContent = answerText(candidate);

  return (metadata?.groundingChunks ?? []).map((chunk, index) => ({
    content: contentByChunk.get(index)?.join("\n\n") ?? fallbackContent,
    time: {},
    title: chunk.web?.title,
    url: chunk.web?.uri,
  }));
};

// ── Execution ──────────────────────────────────────────────────────────

/**
 * Search with Gemini's Google Search grounding tool. Gemini cannot combine search
 * with non-search tools in one request, so results are read from grounding metadata
 * rather than parsed from structured JSON.
 */
const executeSearch = async (
  config: SearchConfig,
  query: string,
  signal: AbortSignal,
): Promise<readonly WebSearch.Result[]> => {
  const response = await fetch(searchURL(config.baseURL, config.model), {
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildSearchInput(query) }], role: "user" }],
      systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] },
      tools: [{ googleSearch: {} }],
    }),
    headers: { "Content-Type": "application/json", "x-goog-api-key": config.apiKey },
    method: "POST",
    signal,
  });
  if (!response.ok) {
    return throwResponseError(response);
  }

  const body = (await response.json()) as GeminiResponse;
  return normalizeResults(toResults(body.candidates?.[FIRST_CANDIDATE]));
};

export { executeSearch, toResults };
