# @varity-labs/mcp

[![npm](https://img.shields.io/npm/v/@varity-labs/mcp)](https://www.npmjs.com/package/@varity-labs/mcp)
[![License: see LICENSE](https://img.shields.io/badge/License-see%20LICENSE-blue.svg)](https://github.com/varity-labs/varity-mcp/blob/main/LICENSE)
[![Status: Beta](https://img.shields.io/badge/Status-Beta-yellow.svg)](https://github.com/varity-labs/varity-mcp)

Use Varity in your AI editor to check costs, deploy a supported app and manage it after launch.

## Start with a cost check

[Install Varity once](#install) for your editor. If Varity is already listed in its MCP settings, enable it and reload the editor instead of adding a second server. Open your project and ask:

> Check my Varity setup and account connection, then estimate what this project would cost. Don't deploy anything.

Installing adds the tools. The setup check (`varity_doctor`) tells you whether you're connected but does not sign you in. You can estimate server costs before signing in. A static site needs a price quote for your signed-in account because the number of sites you already run matters.

### If you need to connect

Ask your assistant to connect Varity (`varity_login`). If available, confirm in the browser tab or follow the link it shows. On a computer without a browser, use the link and short code on another device. Only approve a request you started.

- **`pending`**: After you confirm, ask your assistant to run `varity_login` again to finish the same sign-in.
- **`SIGN_IN_UNAVAILABLE`**: Create a [deploy key](https://developer.store.varity.so/dashboard/settings?tab=api-keys). Set it as `VARITY_DEPLOY_KEY` in your editor's private MCP settings for Varity, then restart the editor. Keep keys out of chat and project files.

Repeat the cost check. Review the price and billing terms before approving a deployment.

If the Portal asks for a payment method before creating a key, you can explore [Chat and Build](https://developer.store.varity.so/dashboard/ai-gateway?tab=chat&mode=build) in your browser instead.

## Install

Use Node.js 22.11 or newer. Choose **one** method below. This package runs locally over stdio. Hosted MCP is a separate service, not a URL you need for this setup.

### One-click install

GitHub does not open editor links, so use the install buttons on the [Varity MCP docs page](https://docs.varity.so/ai-tools/mcp-server-spec/), or open the link for your editor from your browser's address bar:

```text
Cursor:          cursor://anysphere.cursor-deeplink/mcp/install?name=varity&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB2YXJpdHktbGFicy9tY3BAbGF0ZXN0Il19
VS Code:         vscode:mcp/install?%7B%22name%22%3A%22varity%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40varity-labs%2Fmcp%40latest%22%5D%7D
VS Code Insiders: vscode-insiders:mcp/install?%7B%22name%22%3A%22varity%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40varity-labs%2Fmcp%40latest%22%5D%7D
```

Each link sets up `npx -y @varity-labs/mcp@latest` without a key. Then [check your setup](#start-with-a-cost-check).

### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "varity": {
      "command": "npx",
      "args": ["-y", "@varity-labs/mcp@latest"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add varity -- npx -y @varity-labs/mcp@latest
```

### VS Code with Copilot

1. Command Palette → **MCP: Add Server**
2. Select **Command (stdio)**
3. Command: `npx -y @varity-labs/mcp@latest`
4. Name: `Varity`

### Windsurf

Add to `mcp_config.json`:

```json
{
  "mcpServers": {
    "varity": {
      "command": "npx",
      "args": ["-y", "@varity-labs/mcp@latest"]
    }
  }
}
```

### Any MCP-compatible client (stdio)

```json
{
  "mcpServers": {
    "varity": {
      "command": "npx",
      "args": ["-y", "@varity-labs/mcp@latest"]
    }
  }
}
```

## What you can do from your AI editor

The MCP exposes Varity's deploy surface so your AI tool can take action — not just generate code. Try prompts like:

**Deploy your own code**
- "Deploy this project to production"
- "Ship this app live"
- "What would it cost to deploy this on Varity?"

**Deploy a supported public template (one command, no code required)**
- "What templates can Varity deploy?"
- "Which templates need no secrets?"
- "Deploy this public, secret-free template for me"

**Manage live deployments**
- "Show my deployments"
- "What's the URL of my last deploy?"
- "Stop my-app and stop billing it"
- "Why did my deployment fail?"
- "Show the runtime logs for my deployment"
- "How much CPU and memory does my app use?"

**Preview a Vercel migration**
- "Preview what would change when migrating github.com/me/my-app"
- "Show me the Vercel-specific artifacts to replace"

**When your app is live**

Ask your agent to finish with one plain line: where the app is, what it can cost, and how to stop paying. It reads like this:

> Your app is live at `<live URL>`. It costs up to `<monthly maximum>`/month (monthly maximum). To stop billing, ask me to delete it.

The URL comes from `varity_deploy_status` and the monthly maximum from `varity_cost_calculator` or `varity_template_info`. Virtual machines are priced by the hour.

**Docs and pricing**
- "Search Varity docs for environment variables"
- "What is the current estimate for this pricing profile?"
- "What billing projection does my deployed app report?"

## Tools

**Resume a deploy after reconnecting.** Save `data.deployment_id` and `data.run_id`
from the acceptance response. Pass those two lowercase, dashed UUIDs together to
`varity_deploy_status` or `varity_deploy_logs`, signed in to the same account.
Do not substitute `id` (it can differ), an app name or a path.
Status reports that attempt's outcome separately from `current.run_id` and
`current.serving_status`. A successful run doesn't prove which version is serving.
Logs return only that run's saved build error (up to 20 lines), or say none
was recorded. Omit `run_id` to check the deployment or its current logs instead.

| Tool | What it does |
|---|---|
| `varity_search_docs` | Search the Varity documentation |
| `varity_cost_calculator` | Show a current monthly or hourly estimate in USD. A static site price requires a quote for your signed-in account. |
| `varity_balance` | Read your available balance, the amount set aside for your running apps (`reserved_usd`) and the amount owed; the message rounds to cents and the data keeps the exact decimal USD strings; unavailable reads never become zero |
| `varity_doctor` | Check that your environment is ready to deploy |
| `varity_login` | Connect through a browser or device code when available. If unavailable, follow the [deploy key instructions](#if-you-need-to-connect). |
| `varity_logout` | Sign this computer out: revokes the saved sign-in on Varity, then removes it |
| `varity_install_deps` | Install project dependencies |
| `varity_build` | Build the project |
| `varity_open_browser` | Open a URL locally |
| `varity_dev_server` | Start the local development server |
| `varity_create_repo` | Create a GitHub repository and push the project |
| `varity_deploy` | Deploy the current project to production. Before it creates a new app it states the price, when billing starts and the balance hold, and asks you; nothing is sent until you agree. An editor that can show the question always shows it; one that cannot gets the same text back and calls again with `confirm: true` and the agreed prices from that answer. It asks in the same way before it replaces a live app (`confirm_replace: true` and the agreed price), and names the highest plan price the new code can lead to. Hosted MCP takes a public GitHub repository or a prebuilt image. In a local editor, you can also give the project folder's absolute path. With your permission, Varity may save a private copy if available and keep it until you delete the deployment. |
| `varity_deploy_status` | Check the status of a deployment: the current step and time so far while it deploys, how long it took once live, and the last lines of the build error when a build failed |
| `varity_deploy_logs` | Read current runtime logs or a specific run's saved build error |
| `varity_deployment_metrics` | Read the measured CPU, memory, GPU, network, storage, request and latency numbers of a deployment, and the CPU, memory, network and storage of each attached database. A value that was not measured is `null` with a reason, never zero |
| `varity_delete_deployment` | Request deletion; poll `varity_deploy_status` until it is deleted and billing is stopped. If Varity saved a private copy of a folder for this app, that copy is deleted too. |
| `varity_show_deployment` | Show a deployment as a card with its monthly price, status steps and live URL. Only on the hosted toolset that the Varity gateway serves; this stdio package does not register it |
| `varity_set_env` | Set an app's settings (such as API keys) from the project's own `.env` file: you name the settings, the values are read on your computer and never pass through chat. Your app restarts and may be away for a short time; the tool first says so, states what Varity holds from your balance for the app, when it is released and any new price, and asks you |
| `varity_domain_add` | Point your own domain at an app and get the exact DNS record to add at your registrar |
| `varity_domain_verify` | Check whether that DNS record is in place and the domain is live |
| `varity_domain_remove` | Stop serving an app at its custom domain (it keeps its Varity address) |
| `varity_redeploy` | Restart a deployed dynamic or container app from its last successful release at its saved commit; a static site cannot be restarted. An app with an attached database stops for a short time and keeps its data: the tool asks you first, also when the restart changes the price of the app or starts its billing again, and restarts nothing while the app or its price cannot be read. To ship new commits, push and run `varity_deploy` again with the same app name |
| `varity_machines_list` | List your CPU and GPU virtual machines that are still running or billing, one line each (`include_stopped` adds stopped ones; `limit`, default 20, up to 100), optionally with the CPU or, with `gpu`, GPU VM profile catalog |
| `varity_machines_create` | Quote and create a CPU or (`gpu: true`) GPU virtual machine with your SSH public key. Before it creates one it states the hourly price, the amount held and charged as a minimum, and that only deleting the machine stops billing, and asks you like `varity_deploy`; one agreement creates one machine |
| `varity_machines_delete` | Delete a CPU or GPU virtual machine and confirm its billing stopped |
| `varity_list_templates` | List certified gateway-owned Varity templates |
| `varity_template_info` | Show full details for one certified template |
| `varity_deploy_template` | Deploy a public certified template; a template's required settings are read from your project's `.env` file, never typed into chat; private templates are refused. It states the price and the balance hold and asks before it creates anything or replaces a live app of that name, like `varity_deploy` |
| `varity_list_agents` | Backward-compatible alias for `varity_list_templates` |
| `varity_agent_info` | Backward-compatible alias for `varity_template_info` |
| `varity_deploy_agent` | Backward-compatible alias for `varity_deploy_template` |
| `varity_migrate` | Preview Vercel-to-Varity source transformations without mutating or deploying |

## Templates

Varity templates come from the gateway-owned certified catalog. Ask your AI editor "what templates can I deploy?" and it will list the live catalog and inspect each template contract. The MCP deploy tool supports public templates; when a template needs settings (for example an API key), put them in a `.env` file in your project folder and the tool reads them there, so the values never pass through chat. Private templates are refused.

Each template reserves different hardware. Use `varity_template_info` to see the required environment variables, private/public access mode, resources, hardware profile, and certification state before deciding whether the MCP can deploy it.

## End-to-end example

From empty folder to deployed app, all in natural language:

```
You: "Make me a simple landing page for my coffee shop and deploy it"
AI:  Wrote the landing page and ran its local build.
AI:  Deploy accepted. Tracking its durable run until the owner reports a terminal outcome.
AI:  The status owner now reports the app live at https://varity.app/coffee-shop/

You: "Now deploy Agent Zero"
AI:  Agent Zero is certified and does not require environment variables.
AI:  Template deploy accepted. No live URL is claimed until varity_deploy_status proves it.
```

## Pricing

Pricing profiles and values are owned by Varity's live public interface. Ask
your AI editor to use `varity_cost_calculator` for a current estimate; this
package intentionally embeds no price table or billing-policy copy.

## Local setup details

The package supports stdio for local MCP clients such as Cursor, Claude Code,
VS Code, and Windsurf.

```bash
npx -y @varity-labs/mcp@latest
```

For noninteractive use, set `VARITY_DEPLOY_KEY` in the server's environment. Varity checks `VARITY_DEPLOY_KEY` first, then the saved sign-in in `~/.varitykit/config.json`, then the legacy `VARITY_API_KEY`. If the wrong account connects, `varity_doctor` reports which source supplied the key. Restart the client after changing its settings.

Only `varity_migrate` requires the separate `varitykit` CLI (`pipx install varitykit`).

---

**Deploy supported apps from your AI coding tool.**

[Documentation](https://docs.varity.so/ai-tools/mcp-server-spec) · [GitHub](https://github.com/varity-labs/varity-mcp) · [Discord](https://discord.gg/7vWsdwa2Bg)
