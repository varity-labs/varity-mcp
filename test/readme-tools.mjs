/**
 * The README "Tools" table is a guarded copy of the registry (`src/toolsets/`):
 * it is the public npm page, so it lists every registered tool, local and
 * hosted, and nothing else. This test fails when the two drift.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.VARITY_GATEWAY_URL = "https://gw.test";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createVarityServer } = await import("../dist/server.js");

async function toolNames(options) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createVarityServer(options).connect(serverSide);
  const client = new Client({ name: "readme-tools", version: "1" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((tool) => tool.name);
}

function readmeToolRows() {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const section = readme.split(/^## /m).find((part) => part.startsWith("Tools\n"));
  assert.ok(section, "README.md has a '## Tools' section");
  return [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
}

test("the README Tools table lists exactly the registered tools of both toolsets", async () => {
  const registered = new Set([
    ...(await toolNames({})),
    ...(await toolNames({ toolset: "remote", credentialProvider: async () => null })),
  ]);
  const rows = readmeToolRows();
  assert.equal(new Set(rows).size, rows.length, "a README tool row is duplicated");
  assert.deepEqual([...rows].sort(), [...registered].sort());
});
