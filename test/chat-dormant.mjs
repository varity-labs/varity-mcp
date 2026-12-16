// varity_chat (ported dormant from PR #30/#31): absent unless VARITY_MCP_ENABLE_CHAT=1,
// and its public description names no supplier, competitor or free-usage claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("varity_chat is registered only behind VARITY_MCP_ENABLE_CHAT", () => {
  const local = readFileSync(new URL("../src/toolsets/local.ts", import.meta.url), "utf8");
  assert.match(local, /if \(CHAT_ENABLED\) registerChatTool\(server\);/);
  const chat = readFileSync(new URL("../src/tools/chat.ts", import.meta.url), "utf8");
  assert.match(chat, /process\.env\["VARITY_MCP_ENABLE_CHAT"\] === "1"/);
});

test("the chat tool's public text has no supplier, competitor or price claim", async () => {
  let meta;
  const { registerChatTool } = await import("../dist/tools/chat.js");
  registerChatTool({ registerTool: (_name, m) => { meta = m; } });
  const text = `${meta.title} ${meta.description}`;
  assert.doesNotMatch(text, /akash|netlify|no per-token|free|included with/i);
});
