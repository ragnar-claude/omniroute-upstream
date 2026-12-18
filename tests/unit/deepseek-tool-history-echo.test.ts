import assert from "node:assert/strict";
import test from "node:test";
import { DefaultExecutor } from "../../open-sse/executors/default.ts";

test("DeepSeek tool fallback keeps replay and fills only missing assistant fields", () => {
  const model = "deepseek-v4-flash";
  const messages = [
    { role: "user", content: "fake question" },
    { role: "assistant", content: "fake answer" },
    { role: "assistant", content: "fake second answer", reasoning_content: "fake replay" },
  ];
  const executor = new DefaultExecutor("deepseek");
  const transform = (tools: unknown[]) =>
    executor.transformRequest(model, { model, messages, tools }, false, {}) as {
      messages: Array<Record<string, unknown>>;
    };
  const tool = { type: "function", function: { name: "fake_tool", parameters: { type: "object" } } };
  const out = transform([tool]);
  assert.equal(out.messages[0].reasoning_content, undefined);
  assert.equal(out.messages[1].reasoning_content, " ");
  assert.equal(out.messages[2].reasoning_content, "fake replay");
  assert.equal(transform([]).messages[1].reasoning_content, undefined);
});
