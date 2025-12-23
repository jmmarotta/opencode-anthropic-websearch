import { type Plugin, tool } from "@opencode-ai/plugin";
import type { OpencodeClient } from "@opencode-ai/sdk";

type Client = OpencodeClient;

// Constants
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const MODEL = "claude-haiku-4-5-20251001";
const MAX_USES = 5;
const API_URL = "https://api.anthropic.com/v1/messages";
const SPOOF_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

// Types
interface ContentBlock {
  type: string;
  text?: string;
  citations?: Array<{
    type: string;
    url: string;
    title: string;
    cited_text?: string;
  }>;
}

interface ApiResponse {
  content: ContentBlock[];
  error?: { message: string };
}

interface Auth {
  type: string;
  key?: string;
  access?: string;
  refresh?: string;
  expires?: number;
}

type GetAuth = () => Promise<Auth | undefined>;

// Auth registry
const authRegistry = new Map<string, GetAuth>();

// Token refresh helper
async function refreshOAuthToken(
  client: Client,
  auth: Auth
): Promise<{ access: string }> {
  const response = await fetch("https://console.anthropic.com/v1/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: auth.refresh,
      client_id: CLIENT_ID,
    }),
  });

  if (!response.ok) {
    throw new Error(`Token refresh failed: ${response.status}`);
  }

  const json = (await response.json()) as {
    refresh_token: string;
    access_token: string;
    expires_in: number;
  };

  // Persist refreshed token via client
  await client.auth.set({
    path: { id: "anthropic" },
    body: {
      type: "oauth",
      refresh: json.refresh_token,
      access: json.access_token,
      expires: Date.now() + json.expires_in * 1000,
    },
  });

  return { access: json.access_token };
}

// Format response with citations
function formatResponse(content: ContentBlock[]): string {
  const textParts: string[] = [];
  const sources: Map<string, { title: string; url: string }> = new Map();
  let citationIndex = 1;

  for (const block of content) {
    if (block.type === "text" && block.text) {
      let text = block.text;

      if (block.citations && block.citations.length > 0) {
        const citationRefs: string[] = [];
        for (const citation of block.citations) {
          if (citation.url && !sources.has(citation.url)) {
            sources.set(citation.url, {
              title: citation.title || citation.url,
              url: citation.url,
            });
            citationRefs.push(`[${citationIndex}]`);
            citationIndex++;
          } else if (citation.url) {
            // Find existing citation index
            let existingIndex = 1;
            for (const [url] of sources) {
              if (url === citation.url) break;
              existingIndex++;
            }
            citationRefs.push(`[${existingIndex}]`);
          }
        }
        if (citationRefs.length > 0) {
          text += ` ${citationRefs.join("")}`;
        }
      }

      textParts.push(text);
    }
  }

  let result = textParts.join("");

  if (sources.size > 0) {
    result += "\n\n---\n**Sources:**\n";
    let idx = 1;
    for (const [, source] of sources) {
      result += `[${idx}] ${source.title}: ${source.url}\n`;
      idx++;
    }
  }

  return result;
}

// Plugin definition
const AnthropicWebSearchPlugin: Plugin = ({ client }) => {
  return Promise.resolve({
    auth: {
      provider: "anthropic",
      loader(getAuth: GetAuth) {
        authRegistry.set("anthropic", getAuth);
        return Promise.resolve({}); // Don't override existing auth
      },
      methods: [
        {
          type: "api",
          label: "Anthropic API key",
        },
      ],
    },
    tool: {
      anthropic_web_search: tool({
        description:
          "Search the web for current information using Anthropic's web search capability. Use this to find up-to-date information about current events, recent developments, or any topic that may have changed since your knowledge cutoff.",
        args: {
          query: tool.schema.string().describe("The search query"),
        },
        async execute(args, context) {
          const query = args.query?.trim();
          if (!query) {
            throw new Error("The 'query' parameter cannot be empty.");
          }

          const getAuth = authRegistry.get("anthropic");
          if (!getAuth) {
            throw new Error(
              'Missing auth for provider "anthropic". Authenticate via `opencode auth login`.'
            );
          }

          const auth = await getAuth();
          if (!auth) {
            throw new Error(
              'Missing auth for provider "anthropic". Authenticate via `opencode auth login`.'
            );
          }

          let headers: Record<string, string>;
          let messages: Array<{ role: string; content: string }>;

          if (auth.type === "oauth") {
            // Check if token is expired and refresh if needed
            let accessToken = auth.access;
            if (!accessToken || (auth.expires && auth.expires < Date.now())) {
              const refreshed = await refreshOAuthToken(client as Client, auth);
              accessToken = refreshed.access;
            }

            headers = {
              "Content-Type": "application/json",
              Authorization: `Bearer ${accessToken}`,
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "oauth-2025-04-20",
            };

            // OAuth requires spoof prompt
            messages = [{ role: "user", content: `${SPOOF_PROMPT}\n\n${query}` }];
          } else if (auth.type === "api" && auth.key) {
            headers = {
              "Content-Type": "application/json",
              "x-api-key": auth.key,
              "anthropic-version": "2023-06-01",
            };

            messages = [{ role: "user", content: query }];
          } else {
            throw new Error(
              'Invalid auth configuration for provider "anthropic". Authenticate via `opencode auth login`.'
            );
          }

          const response = await fetch(API_URL, {
            method: "POST",
            headers,
            body: JSON.stringify({
              model: MODEL,
              max_tokens: 4096,
              messages,
              tools: [
                {
                  type: "web_search_20250305",
                  name: "web_search",
                  max_uses: MAX_USES,
                },
              ],
            }),
            signal: context.abort,
          });

          if (!response.ok) {
            const errorText = await response.text();
            throw new Error(
              `Anthropic API error (${response.status}): ${errorText}`
            );
          }

          const data = (await response.json()) as ApiResponse;

          if (data.error) {
            throw new Error(`Anthropic API error: ${data.error.message}`);
          }

          return formatResponse(data.content);
        },
      }),
    },
  });
};

export default AnthropicWebSearchPlugin;
