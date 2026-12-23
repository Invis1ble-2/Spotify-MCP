# Spotify MCP — AI Agent Installation Playbook

> **Audience:** AI coding agents (**Antigravity, Codex, Claude Code, DeepSeek Harness, Cursor**, etc.) installing **Spotify MCP** on behalf of a user.
> Follow every step in order. Do **not** skip asking for a permanent path or deploying the 3 Agent Skills.

---

## Step 1 — Ask for a Permanent Install Directory First (CRITICAL)

- **NEVER** clone or install `Spotify-MCP` into a temporary, scratch, or ephemeral directory (such as `scratch/`, `/tmp`, `%TEMP%`, `.gemini/brain/...`, or a throwaway conversation workspace).
- The user's MCP client config will hard-point to `node "<install-dir>/server/index.mjs"`; if the repo lands in a temporary directory, the MCP server will break once that directory is cleaned up.
- **Action:** Ask the user where they want to store `Spotify-MCP` permanently before cloning, and offer sensible platform defaults:
  - Windows: `D:\Spotify-MCP` or `C:\Users\<user>\tools\Spotify-MCP`
  - macOS / Linux: `~/tools/Spotify-MCP` or `~/.local/share/Spotify-MCP`

---

## Step 2 — Check & Install Machine Prerequisites

Check the user's environment before cloning:

1. **`git`** (`git --version`)
2. **Node.js `>= 20.0.0`** (`node -v`) and **`npm`** (`npm -v`)
3. **Official Spotify Desktop** installed on the machine (not the Microsoft Store / web-only version on Windows if `Apps/xpui.spa` is inaccessible — check standard paths below):
   - Windows: `%APPDATA%\Spotify\Apps` (or `%LOCALAPPDATA%\Spotify\Apps`)
   - macOS: `/Applications/Spotify.app/Contents/Resources/Apps`
   - Linux: `/usr/share/spotify/Apps`, `/opt/spotify/Apps`, `~/.local/share/spotify/Apps`, Flatpak, or Snap

If **`Node.js >= 20`** or **`git`** is missing or outdated, proactively install it for the user (ask before elevating permissions if needed):
- **Windows**: `winget install OpenJS.NodeJS.LTS` / `winget install Git.Git`
- **macOS**: `brew install node git`
- **Linux**: `apt` / `dnf` / `pacman` or `nvm install 22`

If Spotify Desktop is missing, ask the user to install official Spotify Desktop (from `https://www.spotify.com/download`) and log in before continuing to Step 3.

---

## Step 3 — Clone, Install Dependencies, Patch Spotify Desktop & Verify

1. Clone the repository into the user's chosen **permanent** directory and install its 2 runtime dependencies (`@modelcontextprotocol/sdk`, `ws`):
   ```bash
   git clone https://github.com/Invis1ble-2/Spotify-MCP.git "<permanent-install-dir>"
   cd "<permanent-install-dir>"
   npm install
   ```

2. Run the zero-Spicetify desktop installer:
   ```bash
   node cli.mjs install
   ```
   - **Standalone mode** (vanilla Spotify Desktop, no Spicetify): backs up factory `Apps/xpui.spa` to `~/.spicetify-mcp/backups/xpui.spa`, extracts to `Apps/xpui/`, and inserts **1 single marked `<script>` tag** into `Apps/xpui/index.html` (zero bytes modified in Spotify's JS bundles).
   - **Coexist mode** (user already has Spicetify themes installed): detects Spicetify automatically without calling `spicetify`, preserves all themes/extensions, strips any legacy `extensions/spicetify-mcp.js` tag, and injects the same 1-line standalone bridge.
   - *(Windows lock tip: if `install` reports `EBUSY` because Spotify holds a lock on `xpui.spa`, close Spotify Desktop first, re-run `node cli.mjs install`, then relaunch Spotify.)*

3. **Restart Spotify Desktop** (on Windows, launch detached via `Start-Process explorer.exe "$env:APPDATA\Spotify\Spotify.exe"` so it stays alive after your shell command exits; on macOS, `open -a Spotify`).

4. Run the **15-point live contract audit**:
   ```bash
   node cli.mjs doctor --deep
   ```
   Verify that all checks report `[PASS]`:
   - `Platform Discovery` (`react_fiber` or `rspack_context`, 100+ services)
   - `Cosmos & Auth` (`nativeIpc=true, authToken=true`)
   - `GraphQL Coverage` (`17/17`)
   - `MetadataExtensions` (9 kinds resolved + live `TRACK_DESCRIPTOR` / `bpm` / `beats` / `vocal` smoke check)
   - `Spotify Services` (`15/15`)

---

## Step 4 — Ask Which Agent Harness(es) to Connect — Wire BOTH MCP + Skills

Ask the user which AI agent framework(s) / harness(es) they want to connect (they may select multiple):
- **Antigravity**
- **Codex**
- **Claude Code**
- **DeepSeek Harness**
- **Cursor**
- **Claude Desktop**
- **Other / Custom MCP & Skills harness**

For **every** selected harness, you MUST configure **both**:
1. **The MCP Server** (`spotify` → `node "<permanent-install-dir>/server/index.mjs"`), AND
2. **All 3 Agent Skills** from `<permanent-install-dir>/skills/`:
   - `skills/spotify-mcp-skill/` *(Master Hub — 31-tool map & routing)*
   - `skills/spotify-discovery/` *(Crate-digging, web/RYM/Pitchfork research, 24h–30d history profiling)*
   - `skills/spotify-dj/` *(Living Radio, 3-tier adaptive mixing, timer loops, voiceover & mix history)*

> **Do NOT skip Skills!** Without the 3 skills deployed into the harness, agents tend to only call `play_uri`/`search` and miss `get_listening_history`, `manage_mix_history`, `get_music_info`, `dj_voiceover`, and the Living Radio workflow.

### Harness Integration Reference

| Harness | 1. MCP Server Registration | 2. Agent Skills Deployment (copy all 3 folders from `<install-dir>/skills/`) |
| :--- | :--- | :--- |
| **Antigravity** | Add `spotify` under `mcpServers` in Antigravity's `mcp_config.json` (typically `~/.gemini/antigravity/mcp_config.json`) | Copy to `~/.agents/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
| **Codex** | Append `[mcp_servers.spotify]` to `~/.codex/config.toml` | Copy to `~/.codex/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
| **Claude Code** | Run `claude mcp add spotify -- node "<install-dir>/server/index.mjs"` (or add to `~/.claude.json`) | Copy to `~/.claude/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` |
| **Cursor** | Add `spotify` under `mcpServers` in `~/.cursor/mcp.json` | Copy to `~/.cursor/skills/{spotify-mcp-skill,spotify-discovery,spotify-dj}` (or workspace `.cursor/skills/`) |
| **Claude Desktop** | Add `spotify` under `mcpServers` in `claude_desktop_config.json` (`%APPDATA%\Claude\` on Win, `~/Library/Application Support/Claude/` on macOS) | N/A (MCP-only) |
| **DeepSeek Harness / Other** | Inspect or ask the user for that harness's MCP config file and add `spotify` pointing to `node "<install-dir>/server/index.mjs"` | Inspect or ask the user for that harness's global skills directory and copy all 3 skill folders there |

#### JSON MCP Snippet (Antigravity / Cursor / Claude Desktop / JSON Harnesses)

```json
{
  "mcpServers": {
    "spotify": {
      "command": "node",
      "args": ["<permanent-install-dir>/server/index.mjs"]
    }
  }
}
```

#### TOML MCP Snippet (Codex `~/.codex/config.toml`)

```toml
[mcp_servers.spotify]
command = "node"
args = ["<permanent-install-dir>/server/index.mjs"]
```

*(Preserve any existing MCP servers in the user's config file — merge cleanly, never overwrite unrelated entries!)*

---

## Step 5 — Final Handoff & Optional Enhancements

1. Summarize what was installed and verified:
   - Permanent repo path
   - Spotify Desktop patch mode (`standalone` or `coexist`) + `doctor --deep` result
   - Exact MCP config file(s) and Skills directory(ies) updated
2. Remind the user to **reload MCP servers** (or open a fresh session) in each configured harness so all **31 tools + 3 skills** activate immediately.
3. Mention two helpful optional commands without forcing them:
   - **After future Spotify Desktop updates**: startup auto-heal re-applies automatically; if ever needed manually, run `node cli.mjs repair`.
   - **Optional AI DJ Voiceover (TTS)**: any OpenAI-compatible `POST /v1/audio/speech` endpoint (cloud or local) can be connected anytime via:
     ```bash
     node cli.mjs set-tts --url <http://endpoint> --model <model> --voice <voice> [--key <api_key>]
     ```
