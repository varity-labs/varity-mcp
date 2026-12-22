import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { successResponse, errorResponse } from "../utils/responses.js";
import { INFRASTRUCTURE } from "../utils/endpoints.js";

// Thin proxy to live documentation. The package ships no embedded doc corpus.
// A short bounded cache avoids a network request per tool call without turning
// one process's first response into permanent documentation authority.

interface DocSection {
  title: string;
  /** The page the section is on; the docs home for text before the first page. */
  page: string;
  url: string;
  body: string;
}

const DOC_CACHE_TTL_MS = 5 * 60 * 1000;
/** The whole read, body included; the docs text is under half a megabyte. */
const DOC_FETCH_TIMEOUT_MS = 6000;
const DOC_MAX_BYTES = 4_000_000;
let sectionsCache: { sections: DocSection[]; fetchedAt: number } | null = null;
let lastFetchFailure: string | null = null;

/** The body as text; a body over the cap is refused as soon as it passes it. */
async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > DOC_MAX_BYTES) throw new Error("the docs text is larger than expected");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Fetch the live llms docs (full content, falling back to the index) and split into sections. */
async function getDocSections(): Promise<DocSection[]> {
  if (sectionsCache && Date.now() - sectionsCache.fetchedAt < DOC_CACHE_TTL_MS) {
    return sectionsCache.sections;
  }
  lastFetchFailure = null;
  const sources = [
    `${INFRASTRUCTURE.DOCS}/llms-full.txt`,
    `${INFRASTRUCTURE.DOCS}/llms.txt`,
  ];
  for (const url of sources) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(DOC_FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        lastFetchFailure = `${url} returned HTTP ${res.status}`;
        continue;
      }
      const text = await readCapped(res);
      const sections = splitIntoSections(text);
      if (sections.length) {
        sectionsCache = { sections, fetchedAt: Date.now() };
        return sections;
      }
    } catch (err) {
      lastFetchFailure = `${url}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return [];
}

/**
 * Split the docs into sections on `#` to `###` headings. A `#` line inside a
 * code fence is a shell comment, not a heading. Each page starts with a heading
 * followed by its `URL:` line; every section below keeps that page's address.
 */
function splitIntoSections(markdown: string): DocSection[] {
  const sections: DocSection[] = [];
  let title = "Documentation";
  let page = title;
  let url: string = INFRASTRUCTURE.DOCS;
  let body: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = body.join("\n").trim();
    if (text) sections.push({ title, page, url, body: text });
    body = [];
  };
  for (const line of markdown.split("\n")) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1];
    if (mark && (fence === null || fence === mark)) fence = fence ? null : mark;
    const heading = fence || mark ? null : /^#{1,3}\s+(.*)$/.exec(line);
    const address = fence ? null : /^URL:\s+(https:\/\/\S+)\s*$/.exec(line);
    if (heading) {
      flush();
      title = heading[1]!.trim();
    } else if (address && address[1]!.startsWith(`${INFRASTRUCTURE.DOCS}/`)) {
      url = address[1]!;
      page = title;
    } else if (line.trim() !== "---") {
      body.push(line);
    }
  }
  flush();
  return sections;
}

/** Words that say nothing about the subject of a question. */
const COMMON_WORDS = new Set(["and", "are", "can", "does", "for", "from", "get", "how", "into", "the", "this", "use", "using", "what", "when", "where", "with", "you", "your", "varity"]);

function subjectWords(query: string): string[] {
  const words = query.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const subject = words.filter((word) => word.length > 2 && !COMMON_WORDS.has(word));
  return [...new Set(subject.length ? subject : words)];
}

/** Sections in order of how many asked words they cover, then of whether a title names them. */
function rankSections(sections: DocSection[], words: string[]): Array<DocSection & { covered: string[] }> {
  return sections
    .map((section) => {
      const [title, page, body] = [section.title, section.page, section.body].map((text) => text.toLowerCase());
      const covered = words.filter((word) => `${title}\n${page}\n${body}`.includes(word));
      const weight = covered.reduce(
        (sum, word) => sum + (title!.includes(word) ? 8 : 0) + (page!.includes(word) ? 4 : 0) + (body!.includes(word) ? 2 : 0),
        0
      );
      return { ...section, covered, weight };
    })
    .filter((section) => section.covered.length > 0)
    .sort((a, b) => b.covered.length - a.covered.length || b.weight - a.weight);
}

export function registerSearchDocsTool(server: McpServer): void {
  server.registerTool(
    "varity_search_docs",
    {
      title: "Search Varity Docs",
      description:
        "Search the live Varity documentation for how-to guides, getting-started tutorials, " +
        "deployment, supported stacks, pricing, and troubleshooting. Content is fetched from the live docs with a five-minute cache.",
      inputSchema: {
        query: z
          .string()
          .describe(
            "Search query (e.g., 'deploy a FastAPI app', 'custom domain', 'pricing')"
          ),
        maxResults: z
          .number()
          .int()
          .min(1)
          .max(10)
          .optional()
          .default(3)
          .describe("Maximum number of results to return, 1 to 10 (default: 3)"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ query, maxResults }) => {
      try {
        const sections = await getDocSections();
        if (!sections.length) {
          return successResponse(
            { results: [], docsUrl: INFRASTRUCTURE.DOCS },
            `Couldn't reach the live docs right now${lastFetchFailure ? ` (${lastFetchFailure})` : ""}. Browse them at ${INFRASTRUCTURE.DOCS}`
          );
        }

        const words = subjectWords(query);
        const matched = rankSections(sections, words).slice(0, maxResults);

        if (!matched.length) {
          return successResponse(
            { results: [], query, docsUrl: INFRASTRUCTURE.DOCS },
            `No matches for "${query}". Browse the full docs at ${INFRASTRUCTURE.DOCS}`
          );
        }

        // A result that leaves part of the question out says so, so it is not read as the answer.
        const results = matched.map((section) => {
          const missing = words.filter((word) => !section.covered.includes(word));
          return {
            title: section.title,
            page: section.page,
            url: section.url,
            content: section.body.slice(0, 1200),
            ...(missing.length ? { does_not_mention: missing } : {}),
          };
        });
        const partial = matched.every((section) => section.covered.length < words.length);

        return successResponse(
          { results, query, totalResults: results.length, docsUrl: INFRASTRUCTURE.DOCS },
          partial
            ? `No page section covers all of "${query}". These ${results.length} are the closest; each names the words it does not mention, so check it does what was asked before you use it.`
            : `Found ${results.length} result(s) for "${query}"`
        );
      } catch (error) {
        return errorResponse(
          "SEARCH_FAILED",
          `Failed to search documentation: ${error}`,
          `Browse the docs directly at ${INFRASTRUCTURE.DOCS}`
        );
      }
    }
  );
}
