import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import module, { createRequire, isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual as equal } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const mcp = "@varity-labs/mcp";
// test/remote-toolset.mjs at 78a4333 and dd709f1. Metrics joined both
// surfaces in 93a614a. Never infer a version contract from the observation.
const shared = [
  "balance", "cost_calculator", "delete_deployment", "deploy", "deploy_logs", "deploy_status",
  "deploy_template", "list_templates", "redeploy", "search_docs", "template_info",
];
const preMetrics = {
  local: [...shared, "agent_info", "build", "create_repo", "deploy_agent", "dev_server", "doctor",
    "domain_add", "domain_remove", "domain_verify", "install_deps", "list_agents", "login", "logout",
    "machines_create", "machines_delete", "machines_list", "migrate", "open_browser", "set_env"],
  remote: [...shared, "show_deployment"],
};
const reviewed = new Map([
  ["2.3.30", preMetrics],
  ["2.3.32", {
    local: [...preMetrics.local, "deployment_metrics"],
    remote: [...preMetrics.remote, "deployment_metrics"],
  }],
]);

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
    check(nextCursor === undefined);
    tools.sort((a, b) => compare(a.name, b.name));
    const names = reviewed.get(version)[toolset];
    check(equal(tools.map(t => t.name), names.map(name => `varity_${name}`).sort()));
    for (const t of tools) {
      check(/^[\w.-]{1,128}$/.test(t.name) && t.title?.trim() && t.description?.trim()
        && ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]
          .every(hint => typeof t.annotations?.[hint] === "boolean")
        && t.inputSchema.type === "object");
    }
    return { instructions, tools };
  } finally {
    try { await client.close(); } finally { await server.close(); }
  }
}

const packageName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/;
const exactVersion = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/;

// Use only the reviewing Node installation's bundled npm libraries, before
// loading the target. No npm subprocess, config, registry or writable cache.
function requestValidator(root) {
  const bin = dirname(process.execPath);
  const npm = join(bin, process.platform === "win32" ? "." : "../lib", "node_modules/npm/node_modules");
  const require = createRequire(import.meta.url);
  const semver = require(join(npm, "semver"));
  const npa = require(join(npm, "npm-package-arg"));
  return (name, spec, entry, candidatePack) => {
    const request = npa.resolve(name, spec, root);
    if (request.type === "file") {
      // The isolated candidate can be a vetted local pack, not a version
      // range. Its bytes and package version still need independent custody.
      check(candidatePack && typeof entry.resolved === "string" && entry.resolved.startsWith("file:")
        && npa.resolve(name, entry.resolved, root).fetchSpec === request.fetchSpec);
    } else {
      check((request.type === "version" || request.type === "range")
        && semver.satisfies(entry.version, request.fetchSpec));
    }
  };
}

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
  const validateRequest = requestValidator(root);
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
            // Check every incoming edge, even if a different parent already
            // visited this hoisted package with a compatible range.
            validateRequest(name, spec, packages[child], isolated && !path && child === target);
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
  check(reviewed.has(version));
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
