/**
 * Codex prompt_cache_key for keyless Chat Completions clients.
 *
 * A Chat client (e.g. a Hermes agent) sends no prompt_cache_key, session_id or
 * conversation_id. The Codex executor used to fall back to the account-wide
 * workspaceId, so every such conversation on an account shared ONE key; the backend
 * then spread them across cache machines and turns whose prefix was byte-identical to
 * the previous turn mostly missed (live: ~15% cached input vs ~98% for clients that
 * send their own per-session key on the same accounts). chatCore now derives a
 * conversation-scoped key from the request's session-affinity key, and the executor
 * uses it before the workspaceId fallback.
 *
 * These tests also pin the property caching depends on: the Chat → Responses path is
 * deterministic, and turn N's outbound prefix (tools, instructions, input) is a byte
 * prefix of turn N+1's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CODEX_PROMPT_CACHE_SESSION_MARKER,
  deriveCodexPromptCacheSessionId,
} from "../../open-sse/config/codexIdentity.ts";
import { resolveExecutionCredentials } from "../../open-sse/handlers/chatCore/executionCredentials.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";
import { extractSessionAffinityKey } from "../../src/sse/services/sessionAffinityPin.ts";

const WORKSPACE = "ws-shared-account";
const MODEL = "gpt-5.5";

const SYSTEM = [
  "You are Ryder, the operations employee.",
  "## Duties\n- keep the servers tidy\n- report plainly",
  "x".repeat(2000),
].join("\n\n");

const TOOLS = [
  {
    type: "function",
    function: {
      name: "terminal",
      description: "Run a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" }, timeout: { type: "integer" } },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
];

function toolTurn(n: number) {
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: `call_${n}`,
          type: "function",
          function: { name: "terminal", arguments: JSON.stringify({ command: `df -h /${n}` }) },
        },
      ],
    },
    { role: "tool", tool_call_id: `call_${n}`, content: `result ${n}` },
  ];
}

/** A Hermes-shaped Chat Completions body after `turns` tool round-trips. */
function chatBody(firstUser: string, turns: number) {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: SYSTEM },
    { role: "user", content: firstUser },
  ];
  for (let i = 0; i < turns; i++) messages.push(...toolTurn(i));
  return {
    model: MODEL,
    stream: true,
    stream_options: { include_usage: true },
    max_output_tokens: 4096,
    messages,
    tools: TOOLS,
  };
}

function credentialsFor(body: Record<string, unknown> | null, provider = "codex") {
  return resolveExecutionCredentials({
    credentials: {
      accessToken: "codex-token",
      connectionId: "conn-a",
      providerSpecificData: { workspaceId: WORKSPACE },
    },
    nativeCodexPassthrough: false,
    endpointPath: "/v1/chat/completions",
    targetFormat: FORMATS.OPENAI_RESPONSES,
    provider,
    ccSessionId: null,
    promptCacheSessionKey: body ? extractSessionAffinityKey(body) : null,
  }) as Record<string, unknown> & { providerSpecificData: Record<string, unknown> };
}

async function sendUpstream(
  body: Record<string, unknown>,
  credentials: Record<string, unknown>,
  clientHeaders: Record<string, string> = {}
) {
  const { CodexExecutor } = await import("../../open-sse/executors/codex.ts");
  const executor = new CodexExecutor();
  const originalFetch = globalThis.fetch;
  let headers = new Headers();
  let raw = "";
  globalThis.fetch = async (_url, init) => {
    headers = new Headers(init?.headers);
    raw = String(init?.body || "{}");
    return new Response(JSON.stringify({ id: "resp-cache", object: "response" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await executor.execute({ model: MODEL, body, stream: true, clientHeaders, credentials });
  } finally {
    globalThis.fetch = originalFetch;
  }
  return { headers, raw, body: JSON.parse(raw) as Record<string, unknown> };
}

/** Chat body → Responses (as chatCore does) → Codex executor → captured upstream request. */
async function chatTurnUpstream(chat: Record<string, unknown>) {
  const credentials = credentialsFor(chat);
  const translated = translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES,
    MODEL,
    structuredClone(chat),
    true,
    credentials,
    "codex"
  ) as Record<string, unknown>;
  return sendUpstream(translated, credentials);
}

test("derived key is a stable, content-free UUID per conversation", () => {
  const a = deriveCodexPromptCacheSessionId("input:sha256:abc");
  assert.equal(a, deriveCodexPromptCacheSessionId("input:sha256:abc"));
  assert.match(String(a), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, deriveCodexPromptCacheSessionId("input:sha256:abd"));
  assert.equal(deriveCodexPromptCacheSessionId(""), null);
  assert.equal(deriveCodexPromptCacheSessionId("   "), null);
  assert.equal(deriveCodexPromptCacheSessionId(null), null);
});

test("derived key is scoped per API key: same conversation key, different callers differ", () => {
  const sessionKey = "input:sha256:abc";
  const a = deriveCodexPromptCacheSessionId(sessionKey, "key-employee-a");
  const b = deriveCodexPromptCacheSessionId(sessionKey, "key-employee-b");
  assert.ok(a && b);
  assert.notEqual(a, b);
  assert.equal(a, deriveCodexPromptCacheSessionId(sessionKey, "key-employee-a"));
  assert.notEqual(a, deriveCodexPromptCacheSessionId(sessionKey));
  // No API key (local/unauthenticated caller) keeps the unscoped key.
  assert.equal(
    deriveCodexPromptCacheSessionId(sessionKey, null),
    deriveCodexPromptCacheSessionId(sessionKey)
  );
});

test("execution credentials scope the derived key by the caller's API key", () => {
  const chat = chatBody("Wake 101: check the disk", 0);
  const sessionKey = extractSessionAffinityKey(chat);
  const scoped = (apiKeyId: string | null) =>
    (
      resolveExecutionCredentials({
        credentials: {
          accessToken: "codex-token",
          connectionId: "conn-a",
          providerSpecificData: { workspaceId: WORKSPACE },
        },
        nativeCodexPassthrough: false,
        endpointPath: "/v1/chat/completions",
        targetFormat: FORMATS.OPENAI_RESPONSES,
        provider: "codex",
        ccSessionId: null,
        promptCacheSessionKey: sessionKey,
        promptCacheScope: apiKeyId,
      }) as { providerSpecificData: Record<string, unknown> }
    ).providerSpecificData[CODEX_PROMPT_CACHE_SESSION_MARKER];
  assert.equal(scoped("key-a"), deriveCodexPromptCacheSessionId(sessionKey, "key-a"));
  assert.notEqual(scoped("key-a"), scoped("key-b"));
  assert.equal(scoped(null), deriveCodexPromptCacheSessionId(sessionKey));
});

test("execution credentials carry the derived key for codex only", () => {
  const chat = chatBody("Wake 101: check the disk", 0);
  const codex = credentialsFor(chat);
  assert.equal(
    codex.providerSpecificData[CODEX_PROMPT_CACHE_SESSION_MARKER],
    deriveCodexPromptCacheSessionId(extractSessionAffinityKey(chat))
  );
  assert.equal(codex.providerSpecificData.workspaceId, WORKSPACE);
  const other = credentialsFor(chat, "openai");
  assert.equal(other.providerSpecificData[CODEX_PROMPT_CACHE_SESSION_MARKER], undefined);
  const keyless = credentialsFor(null);
  assert.equal(keyless.providerSpecificData[CODEX_PROMPT_CACHE_SESSION_MARKER], undefined);
});

test("keyless chat conversation gets a per-conversation prompt_cache_key, not the workspace", async () => {
  const chat = chatBody("Wake 101: check the disk", 1);
  const { headers, body } = await chatTurnUpstream(chat);
  const expected = deriveCodexPromptCacheSessionId(extractSessionAffinityKey(chat));
  assert.equal(body.prompt_cache_key, expected);
  assert.notEqual(body.prompt_cache_key, WORKSPACE);
  // Same id on the session header, as the official Codex client sends them.
  assert.equal(headers.get("session_id"), expected);
});

test("turns of one conversation keep the key; another conversation gets its own", async () => {
  const t1 = await chatTurnUpstream(chatBody("Wake 101: check the disk", 1));
  const t2 = await chatTurnUpstream(chatBody("Wake 101: check the disk", 2));
  const other = await chatTurnUpstream(chatBody("Wake 102: rotate the logs", 1));
  assert.equal(t1.body.prompt_cache_key, t2.body.prompt_cache_key);
  assert.notEqual(t1.body.prompt_cache_key, other.body.prompt_cache_key);
});

test("Chat → Codex serialization is deterministic and each turn extends the previous prefix", async () => {
  const first = await chatTurnUpstream(chatBody("Wake 101: check the disk", 2));
  const again = await chatTurnUpstream(chatBody("Wake 101: check the disk", 2));
  assert.equal(first.raw, again.raw, "same request must serialize byte-identically");

  const next = await chatTurnUpstream(chatBody("Wake 101: check the disk", 3));
  assert.equal(JSON.stringify(next.body.tools), JSON.stringify(first.body.tools));
  assert.equal(next.body.instructions, first.body.instructions);
  const prevInput = first.body.input as unknown[];
  const nextInput = next.body.input as unknown[];
  assert.ok(nextInput.length > prevInput.length);
  assert.equal(
    JSON.stringify(nextInput.slice(0, prevInput.length)),
    JSON.stringify(prevInput),
    "turn N input must be a byte prefix of turn N+1 input"
  );
});

test("a client's own prompt_cache_key or session id still wins, headers unchanged", async () => {
  const chat = chatBody("Wake 101: check the disk", 1);
  const withDerived = credentialsFor(chat);
  const withoutDerived = credentialsFor(null);
  const derived = withDerived.providerSpecificData[CODEX_PROMPT_CACHE_SESSION_MARKER];
  const cases: Array<[Record<string, unknown>, Record<string, string>, unknown]> = [
    [{ prompt_cache_key: "client-key-1" }, {}, "client-key-1"],
    [{ session_id: "client-sess-1" }, {}, "client-sess-1"],
    // A session presented only as a header never reached the body key: it used to fall
    // back to the workspace too, and now gets the conversation key instead.
    [{}, { "session-id": "client-header-sess" }, derived],
  ];
  for (const [extra, clientHeaders, expectedKey] of cases) {
    const body = () => ({ model: MODEL, input: [{ role: "user", content: "hi" }], ...extra });
    const after = await sendUpstream(body(), withDerived, clientHeaders);
    const before = await sendUpstream(body(), withoutDerived, clientHeaders);
    assert.equal(after.body.prompt_cache_key, expectedKey);
    assert.equal(after.headers.get("session_id"), before.headers.get("session_id"));
  }
});

test("without a derived key the workspace fallback is unchanged", async () => {
  const { body, headers } = await sendUpstream(
    { model: MODEL, input: [{ role: "user", content: "hi" }] },
    { accessToken: "codex-token", providerSpecificData: { workspaceId: WORKSPACE } }
  );
  assert.equal(body.prompt_cache_key, WORKSPACE);
  assert.equal(headers.get("session_id"), null);
});
