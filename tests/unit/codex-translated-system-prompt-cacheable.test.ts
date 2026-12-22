/**
 * Codex: a translated Chat client's system prompt must sit in the cached prefix.
 *
 * The Chat → Responses translator hoists the first system message into
 * `instructions`. The Codex backend leaves `instructions` out of the cached prefix, so
 * a keyless Chat client (Hermes agents) paid for its whole system prompt as uncached
 * input on every turn. Live on Three, Dec 22: every gpt-6.2-sol turn cached exactly
 * the previous prompt minus the system prompt (cato 13,919 tokens per call, oliver
 * 19,023), while Claude turns of the same conversations cached ~90%.
 *
 * For Codex the translator now keeps that text first in `input` as a developer message
 * (the shape native Codex clients send) and the executor sends its neutral default as
 * `instructions`. Other Responses targets, native passthrough and stored response chains
 * keep their `instructions` as before.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { CODEX_CHAT_DEFAULT_INSTRUCTIONS } from "../../open-sse/config/codexInstructions.ts";
import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import { FORMATS } from "../../open-sse/translator/formats.ts";
import { translateRequest } from "../../open-sse/translator/index.ts";

const MODEL = "gpt-5.5";
const SYSTEM = ["You are Helen, the chief of staff.", "## Duties", "y".repeat(4000)].join("\n\n");
const TOOLS = [
  {
    type: "function",
    function: {
      name: "terminal",
      description: "Run a shell command",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

function chatBody(turns: number, system: unknown = SYSTEM) {
  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: system },
    { role: "user", content: "Wake 201: review the queue" },
  ];
  for (let i = 0; i < turns; i++) {
    messages.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: `call_${i}`,
            type: "function",
            function: { name: "terminal", arguments: JSON.stringify({ command: `ls /${i}` }) },
          },
        ],
      },
      { role: "tool", tool_call_id: `call_${i}`, content: `result ${i}` }
    );
  }
  return { model: MODEL, stream: true, messages, tools: TOOLS };
}

const credentials = { accessToken: "t", providerSpecificData: {} };

function translate(chat: Record<string, unknown>, provider: string) {
  return translateRequest(
    FORMATS.OPENAI,
    FORMATS.OPENAI_RESPONSES,
    MODEL,
    structuredClone(chat),
    true,
    credentials,
    provider
  ) as Record<string, unknown>;
}

function upstream(chat: Record<string, unknown>) {
  const translated = translate(chat, "codex");
  return new CodexExecutor().transformRequest(MODEL, translated, true, {
    ...credentials,
    requestEndpointPath: "/responses",
  } as never) as Record<string, unknown>;
}

function firstItem(body: Record<string, unknown>) {
  return (body.input as Array<Record<string, unknown>>)[0];
}

test("translated system prompt is the leading developer input item, instructions are neutral", () => {
  const out = upstream(chatBody(1));
  assert.equal(out.instructions, CODEX_CHAT_DEFAULT_INSTRUCTIONS);
  const first = firstItem(out);
  assert.equal(first.role, "developer");
  assert.deepEqual(first.content, [{ type: "input_text", text: SYSTEM }]);
  assert.equal(first.status, undefined, "same shape native Codex clients send");
  assert.equal((out.input as Array<Record<string, unknown>>)[1].role, "user");
  assert.equal(JSON.stringify(out).split("You are Helen").length - 1, 1, "prompt sent once");
});

test("content-part system prompts are moved the same way", () => {
  const parts = [
    { type: "text", text: "You are Helen, the chief of staff." },
    { type: "text", text: "## Duties" },
  ];
  const out = upstream(chatBody(0, parts));
  assert.equal(out.instructions, CODEX_CHAT_DEFAULT_INSTRUCTIONS);
  assert.equal(firstItem(out).role, "developer");
  assert.deepEqual(firstItem(out).content, [
    { type: "input_text", text: "You are Helen, the chief of staff." },
    { type: "input_text", text: "## Duties" },
  ]);
});

test("each turn's input (system prompt included) is a byte prefix of the next turn's", () => {
  const t1 = upstream(chatBody(2));
  const t2 = upstream(chatBody(3));
  assert.equal(t1.instructions, t2.instructions);
  assert.equal(JSON.stringify(t1.tools), JSON.stringify(t2.tools));
  const a = t1.input as unknown[];
  const b = t2.input as unknown[];
  assert.ok(b.length > a.length);
  assert.equal(JSON.stringify(b.slice(0, a.length)), JSON.stringify(a));
});

test("a chat request without a system prompt still gets the neutral instructions only", () => {
  const chat = { model: MODEL, stream: true, messages: [{ role: "user", content: "hello" }] };
  const out = upstream(chat);
  assert.equal(out.instructions, CODEX_CHAT_DEFAULT_INSTRUCTIONS);
  assert.equal(firstItem(out).role, "user");
});

test("other Responses targets still receive the system prompt as instructions", () => {
  const out = translate(chatBody(1), "openai");
  assert.equal(out.instructions, SYSTEM);
  assert.equal(firstItem(out).role, "user");
});

test("native passthrough keeps the client's own instructions", () => {
  const out = new CodexExecutor().transformRequest(
    MODEL,
    {
      _nativeCodexPassthrough: true,
      instructions: "native client instructions",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    },
    true,
    { requestEndpointPath: "/responses" } as never
  ) as Record<string, unknown>;
  assert.equal(out.instructions, "native client instructions");
  assert.equal(firstItem(out).role, "user");
});

test("a stored-response continuation keeps its instructions out of input", () => {
  const out = new CodexExecutor().transformRequest(
    MODEL,
    {
      instructions: "keep this",
      previous_response_id: "resp_prev_1",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }],
    },
    true,
    {
      requestEndpointPath: "/responses",
      providerSpecificData: { openaiStoreEnabled: true },
    } as never
  ) as Record<string, unknown>;
  assert.equal(out.instructions, "keep this");
  assert.equal(firstItem(out).role, "user");
});
