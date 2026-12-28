import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import module, { createRequire, isBuiltin } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const mcp = "@varity-labs/mcp";
function read(path) {
  check(realpathSync(path) === path && lstatSync(path).isFile());
  return JSON.parse(readFileSync(path, "utf8"));
}
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
function check(ok) {
  if (!ok) throw new Error();
}

function digest(value) {
  const json = JSON.stringify(value, (_, v) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
  return createHash("sha256").update(json).digest("hex");
}

async function surface(require, factory, version, toolset) {
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");
  const [left, right] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "release-audit", version: "1" });
  const server = factory({ toolset, credentialProvider: async () => null });
  try {
    await server.connect(left);
    await client.connect(right, { timeout: 5000 });
    const info = client.getServerVersion();
    const instructions = client.getInstructions();
    check(info.name === "varity" && info.version === version && instructions?.trim());
    const { tools, nextCursor } = await client.listTools(undefined, { timeout: 5000 });
    check(nextCursor === undefined && tools.length && new Set(tools.map(t => t.name)).size === tools.length);
    for (const t of tools) {
      check(/^[\w.-]{1,128}$/.test(t.name) && t.title?.trim() && t.description?.trim()
        && ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]
          .every(hint => typeof t.annotations?.[hint] === "boolean")
        && t.inputSchema.type === "object");
    }
    return { instructions, tools: tools.sort((a, b) => compare(a.name, b.name)) };
  } finally {
    try { await client.close(); } finally { await server.close(); }
  }
}

const packageName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;
const exactVersion = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;
function validateEntry(path, entry) {
  check(object(entry) && !Object.hasOwn(entry, "link")
    && (entry.dev === undefined || typeof entry.dev === "boolean"));
  if (!path) return;
  check(path.startsWith("node_modules/") && path.slice("node_modules/".length)
    .split("/node_modules/").every(n => packageName.test(n)));
  check(typeof entry.version === "string" && exactVersion.test(entry.version)
    && typeof entry.integrity === "string" && /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(entry.integrity));
}

// Walk the installed dependency edges, not just the lock rows: an omitted
// transitive package or a nearer untracked copy must not disappear from the hash.
function runtimeTree(root, isolated) {
  check(realpathSync(root) === root);
  const { lockfileVersion, packages } = read(join(root, "package-lock.json"));
  check(lockfileVersion === 3 && object(packages) && object(packages[""]));
  const target = isolated ? `node_modules/${mcp}` : "";
  const records = [];
  for (const path of Object.keys(packages).sort()) {
    const entry = packages[path];
    validateEntry(path, entry);
    if (path && path !== target && !entry.dev) {
      records.push({ path, version: entry.version, integrity: entry.integrity });
    }
  }
  const visited = new Map();
  function visit(path) {
    if (visited.has(path)) return;
    const entry = packages[path];
    check(entry && !entry.dev);
    const pkg = read(join(root, path, "package.json"));
    check(object(pkg) && pkg.version === entry.version
      && (!path || pkg.name === path.split("node_modules/").at(-1))
      && (entry.name === undefined || entry.name === pkg.name));
    visited.set(path, pkg);
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const deps = pkg[field] === undefined ? {} : pkg[field];
      check(object(deps) && equal(deps, entry[field] === undefined ? {} : entry[field]));
      for (const [name, spec] of Object.entries(deps)) {
        check(packageName.test(name) && typeof spec === "string" && spec.trim());
        let parent = path;
        while (true) {
          const child = `${parent ? `${parent}/` : ""}node_modules/${name}`;
          if (packages[child] || lstatSync(join(root, child), { throwIfNoEntry: false })) {
            visit(child);
            break;
          }
          if (!parent) {
            check(field === "peerDependencies" && pkg.peerDependenciesMeta?.[name]?.optional === true);
            break;
          }
          parent = parent.slice(0, Math.max(0, parent.lastIndexOf("/node_modules/")));
        }
      }
    }
  }
  visit("");
  const pkg = visited.get(target);
  check(pkg?.name === mcp && typeof pkg.version === "string" && exactVersion.test(pkg.version)
    && pkg.dependencies?.["@modelcontextprotocol/sdk"] && records.length && records.every(r => visited.has(r.path)));
  if (isolated) {
    const project = visited.get("");
    check(project.name !== mcp && equal(Object.keys(project.dependencies), [mcp])
      && !Object.keys(project.optionalDependencies ?? {}).length && !Object.keys(project.peerDependencies ?? {}).length);
  }
  return { target, version: pkg.version, dependencies: digest(records), visited };
}

async function measure(args) {
  const isolated = args[0] === "--isolated";
  check(isolated ? args.length === 2 && args[1] : args.length === 1 && args[0] === "--source");
  const root = isolated ? resolve(args[1]) : resolve(import.meta.dirname, "..");
  const { target, version, dependencies, visited } = runtimeTree(root, isolated);
  const require = createRequire(join(root, target, "package.json"));
  // Apply to both ESM and CommonJS, including imports within the target SDK.
  module.registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (!isBuiltin(result.url)) {
        const path = fileURLToPath(result.url);
        const local = relative(root, path).split(sep).join("/");
        check(path.startsWith(root + sep) && realpathSync(path) === path);
        const owner = local.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1] ?? "";
        check(visited.has(owner) && (owner || !isolated));
      }
      return result;
    },
  });
  const server = require.resolve(`${mcp}/server`);
  check(server === join(root, target, "dist/server.js"));
  const { createVarityServer } = await import(pathToFileURL(server));
  const local = await surface(require, createVarityServer, version, "local");
  const remote = await surface(require, createVarityServer, version, "remote");
  return { mode: isolated ? "isolated" : "source", version, local: local.tools.length, remote: remote.tools.length,
    catalog: digest({ local, remote }), dependencies };
}

// Trusted packages only. Keep ambient telemetry settings and incidental target
// diagnostics out of the measurement; a worker is not a security sandbox.
if (isMainThread) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: process.argv.slice(2), env: {}, execArgv: [], stdout: true, stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  const timer = setTimeout(() => worker.terminate(), 30000);
  let result;
  worker.once("message", value => { result = value; });
  worker.once("error", () => { process.exitCode = 1; });
  worker.once("exit", code => {
    clearTimeout(timer);
    if (code || !result || process.exitCode) process.exitCode = 1;
    else console.log(JSON.stringify(result));
  });
} else {
  parentPort.postMessage(await measure(workerData));
}
