import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { BACKUPS_DIR, CONFIG_DIR, detectSpotifyAppsDir, PATCH_STATE_FILE } from './config.mjs';

export const BRIDGE_SCRIPT_NAME = 'spotify-mcp-bridge.js';
export const MARKER_START = '<!-- spotify-mcp:start -->';
export const MARKER_END = '<!-- spotify-mcp:end -->';
export const PATCHER_VERSION = '0.6.0';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

/**
 * Pure-Node zero-dependency ZIP extractor for Spotify's `xpui.spa` archive.
 * Supports Store (method 0) and Deflate (method 8) with path-traversal protection.
 */
export function extractZipArchive(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error(`Invalid ZIP archive (too small): ${zipPath}`);
  }

  // Locate End of Central Directory (EOCD) scanning backwards up to 64KB + 22 bytes
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(`Could not locate ZIP End of Central Directory in ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > buf.length) {
    throw new Error(`Corrupt ZIP central directory bounds in ${zipPath}`);
  }

  const resolvedRoot = path.resolve(destDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  let cursor = cdOffset;
  let extractedFiles = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error(`Corrupt ZIP central directory entry #${i} in ${zipPath}`);
    }

    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + fileNameLen).toString('utf8');
    cursor += 46 + fileNameLen + extraLen + commentLen;

    const cleanName = rawName.replaceAll('\\', '/').replace(/^\/+/, '');
    if (!cleanName) continue;

    const outPath = path.resolve(resolvedRoot, cleanName);
    if (outPath !== resolvedRoot && !outPath.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Blocked unsafe ZIP path traversal entry: ${rawName}`);
    }

    if (cleanName.endsWith('/')) {
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new Error(`Invalid ZIP local file header for "${cleanName}"`);
    }

    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry data for "${cleanName}"`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let fileBytes;
    if (compressionMethod === 0) {
      fileBytes = compressedSlice;
    } else if (compressionMethod === 8) {
      fileBytes = zlib.inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for "${cleanName}"`);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, fileBytes);
    extractedFiles++;
  }

  return { extractedFiles, totalEntries, destDir: resolvedRoot };
}

export function buildInjectedTag(scriptName = BRIDGE_SCRIPT_NAME) {
  return `${MARKER_START}<script defer src="${scriptName}"></script>${MARKER_END}`;
}

export function hasInjectedTag(html) {
  return typeof html === 'string' && html.includes(MARKER_START) && html.includes(MARKER_END);
}

export function hasSpicetifyMarkers(html) {
  return typeof html === 'string' && /spicetifyWrapper\.js|Spicetify\.Config/i.test(html);
}

export function hasLegacySpicetifyExtensionTag(html) {
  return typeof html === 'string' && /<script[^>]+extensions\/spicetify-mcp\.js[^>]*>\s*<\/script>/i.test(html);
}

export function stripInjectedTags(html, options = {}) {
  const { stripLegacy = false } = options;
  let out = String(html || '');
  // Remove our marked block (including optional surrounding newline)
  out = out.replace(
    new RegExp(`\\r?\\n?${escapeRegExp(MARKER_START)}[\\s\\S]*?${escapeRegExp(MARKER_END)}`, 'g'),
    ''
  );
  if (stripLegacy) {
    out = out.replace(/\r?\n?<script[^>]+extensions\/spicetify-mcp\.js[^>]*>\s*<\/script>/gi, '');
  }
  return out;
}

export function injectScriptIntoHtml(html, scriptName = BRIDGE_SCRIPT_NAME, options = {}) {
  const { stripLegacy = true } = options;
  const cleaned = stripInjectedTags(html, { stripLegacy });
  const tag = buildInjectedTag(scriptName);
  const bodyCloseRe = /<\/body\s*>/i;
  if (bodyCloseRe.test(cleaned)) {
    return cleaned.replace(bodyCloseRe, `\n${tag}\n</body>`);
  }
  return `${cleaned}\n${tag}\n`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function renderBridgeScript(bridgeSrcPath, config) {
  const template = fs.readFileSync(bridgeSrcPath, 'utf8');
  return template
    .replaceAll('__SPICETIFY_MCP_PORT__', String(config.port))
    .replaceAll('__SPICETIFY_MCP_TOKEN__', String(config.token || ''))
    .replaceAll('__SPOTIFY_MCP_BRIDGE_VERSION__', PATCHER_VERSION);
}

export function loadPatchState(stateFile = PATCH_STATE_FILE) {
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore corrupt state
  }
  return null;
}

export function savePatchState(state, stateFile = PATCH_STATE_FILE) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
  return state;
}

export function clearPatchState(stateFile = PATCH_STATE_FILE) {
  try {
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  } catch {
    // ignore
  }
}

export function inspectPatchStatus(options = {}) {
  const appsDir = options.appsDir || detectSpotifyAppsDir();
  const backupsDir = options.backupsDir || BACKUPS_DIR;
  const stateFile = options.stateFile || PATCH_STATE_FILE;
  const savedState = loadPatchState(stateFile);

  if (!appsDir || !fs.existsSync(appsDir)) {
    return {
      found: false,
      appsDir: appsDir || null,
      mode: 'missing_spotify',
      patched: false,
      needsHeal: false,
      reason: 'Spotify Apps directory not found',
      savedState,
    };
  }

  const spaPath = path.join(appsDir, 'xpui.spa');
  const xpuiDir = path.join(appsDir, 'xpui');
  const indexHtmlPath = path.join(xpuiDir, 'index.html');
  const bridgePath = path.join(xpuiDir, BRIDGE_SCRIPT_NAME);
  const backupSpaPath = path.join(backupsDir, 'xpui.spa');

  const hasSpa = fs.existsSync(spaPath);
  const hasXpuiDir = fs.existsSync(xpuiDir);
  const hasIndexHtml = fs.existsSync(indexHtmlPath);
  const hasBridgeScript = fs.existsSync(bridgePath);
  const hasBackupSpa = fs.existsSync(backupSpaPath);

  const html = hasIndexHtml ? fs.readFileSync(indexHtmlPath, 'utf8') : '';
  const hasBridgeMarker = hasInjectedTag(html);
  const hasSpicetify = hasSpicetifyMarkers(html);
  const hasLegacyTag = hasLegacySpicetifyExtensionTag(html);

  let mode = 'uninstalled';
  if (hasSpicetify) {
    mode = 'coexist';
  } else if (hasXpuiDir && (hasBridgeMarker || savedState?.mode === 'standalone')) {
    mode = 'standalone';
  } else if (hasSpa && !hasXpuiDir) {
    mode = savedState?.mode === 'standalone' ? 'standalone' : 'uninstalled';
  } else if (hasXpuiDir) {
    mode = 'coexist';
  }

  let patched = Boolean(hasXpuiDir && hasIndexHtml && hasBridgeMarker && hasBridgeScript);
  let needsHeal = false;
  let reason = 'ok';

  if (hasSpa && hasXpuiDir && !hasSpicetify) {
    // Spotify auto-update dropped a fresh xpui.spa alongside our unpacked xpui/!
    // CEF prioritizes xpui.spa over xpui/, so our injection won't load until re-patched.
    patched = false;
    needsHeal = Boolean(savedState);
    reason = 'spotify_update_recreated_xpui_spa';
  } else if (hasSpa && !hasXpuiDir) {
    patched = false;
    needsHeal = Boolean(savedState);
    reason = savedState ? 'spotify_update_replaced_xpui' : 'not_installed';
  } else if (!hasBridgeMarker || !hasBridgeScript) {
    patched = false;
    needsHeal = Boolean(savedState);
    reason = hasSpicetify
      ? 'index_html_missing_marker_after_spicetify_apply'
      : savedState
        ? 'bridge_or_marker_missing'
        : 'not_installed';
  } else if (hasBridgeScript && options.expectedBridgeHash) {
    const currentHash = sha256File(bridgePath);
    if (currentHash !== options.expectedBridgeHash) {
      needsHeal = true;
      reason = 'bridge_script_outdated';
    }
  }

  return {
    found: true,
    appsDir,
    spaPath,
    xpuiDir,
    indexHtmlPath,
    bridgePath,
    backupSpaPath,
    hasSpa,
    hasXpuiDir,
    hasIndexHtml,
    hasBridgeScript,
    hasBridgeMarker,
    hasSpicetify,
    hasLegacyTag,
    hasBackupSpa,
    mode,
    patched,
    needsHeal,
    reason,
    savedState,
  };
}

/**
 * Installs Spotify MCP directly into Spotify Desktop with zero Spicetify CLI dependency.
 * - Standalone mode: backs up xpui.spa, extracts to Apps/xpui/, swaps xpui.spa out,
 *   copies spotify-mcp-bridge.js, and inserts ONE marked <script> tag before </body>.
 * - Coexist mode (Apps/xpui/ already exists, e.g., user keeps Spicetify themes):
 *   writes spotify-mcp-bridge.js and inserts the exact same single <script> tag without
 *   touching xpui-modules.js or calling `spicetify`.
 */
export function installPatch(options) {
  const {
    bridgeSrcPath,
    config,
    appsDir = detectSpotifyAppsDir(),
    backupsDir = BACKUPS_DIR,
    stateFile = PATCH_STATE_FILE,
    forceReextract = false,
  } = options;

  if (!appsDir || !fs.existsSync(appsDir)) {
    throw new Error(
      'Could not locate Spotify Desktop Apps directory. ' +
        'Make sure official Spotify Desktop is installed (or set SPOTIFY_APPS_DIR).'
    );
  }
  if (!bridgeSrcPath || !fs.existsSync(bridgeSrcPath)) {
    throw new Error(`Bridge script source not found: ${bridgeSrcPath}`);
  }

  const spaPath = path.join(appsDir, 'xpui.spa');
  const xpuiDir = path.join(appsDir, 'xpui');
  const indexHtmlPath = path.join(xpuiDir, 'index.html');
  const bridgePath = path.join(xpuiDir, BRIDGE_SCRIPT_NAME);
  const backupSpaPath = path.join(backupsDir, 'xpui.spa');

  const hasSpa = fs.existsSync(spaPath);
  const hasXpuiDir = fs.existsSync(xpuiDir);
  const existingHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : '';
  const hasSpicetify = hasSpicetifyMarkers(existingHtml);

  let mode = 'coexist';
  let spaHash = null;
  let extractedFiles = 0;

  if (hasSpa && (!hasXpuiDir || !hasSpicetify || forceReextract)) {
    // Pure standalone extraction path (also handles Spotify auto-update dropping a new xpui.spa!)
    mode = 'standalone';
    spaHash = sha256File(spaPath);

    fs.mkdirSync(backupsDir, { recursive: true });
    // Always store the latest clean upstream xpui.spa in backupsDir before removing it from Apps/
    fs.copyFileSync(spaPath, backupSpaPath);

    // Extract to a staging dir inside Apps/ first, then swap cleanly so a partial failure never corrupts Apps/xpui
    const stagingDir = path.join(appsDir, `.xpui-mcp-staging-${process.pid}`);
    try {
      if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      const res = extractZipArchive(spaPath, stagingDir);
      extractedFiles = res.extractedFiles;

      if (hasXpuiDir) {
        fs.rmSync(xpuiDir, { recursive: true, force: true });
      }
      fs.renameSync(stagingDir, xpuiDir);
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    // Remove Apps/xpui.spa so Spotify CEF loads unpacked Apps/xpui/ (original safely backed up in backupsDir)
    try {
      fs.unlinkSync(spaPath);
    } catch (err) {
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        throw new Error(
          `Spotify Desktop currently holds a lock on "${spaPath}". ` +
            'Please close Spotify Desktop and re-run `node cli.mjs install` (your backup is safe).'
        );
      }
      throw err;
    }
  } else if (hasXpuiDir && fs.existsSync(indexHtmlPath)) {
    mode = hasSpicetify ? 'coexist' : loadPatchState(stateFile)?.mode || 'coexist';
    spaHash = loadPatchState(stateFile)?.spaHash || null;
  } else {
    throw new Error(
      `Neither xpui.spa nor unpacked xpui/index.html was found inside "${appsDir}".`
    );
  }

  // Write rendered standalone bridge script
  const rendered = renderBridgeScript(bridgeSrcPath, config);
  fs.writeFileSync(bridgePath, rendered, 'utf8');
  const bridgeHash = sha256Buffer(Buffer.from(rendered, 'utf8'));

  // Inject single marked <script> tag into Apps/xpui/index.html (zero edits to any Spotify JS bundle!)
  const currentHtml = fs.readFileSync(indexHtmlPath, 'utf8');
  const hadLegacyTag = hasLegacySpicetifyExtensionTag(currentHtml);
  const nextHtml = injectScriptIntoHtml(currentHtml, BRIDGE_SCRIPT_NAME, { stripLegacy: true });
  fs.writeFileSync(indexHtmlPath, nextHtml, 'utf8');

  const state = {
    version: PATCHER_VERSION,
    mode,
    appsDir,
    xpuiDir,
    bridgePath,
    backupSpaPath: fs.existsSync(backupSpaPath) ? backupSpaPath : null,
    spaHash,
    bridgeHash,
    hasSpicetify,
    patchedAt: new Date().toISOString(),
  };
  savePatchState(state, stateFile);

  return {
    ok: true,
    mode,
    appsDir,
    xpuiDir,
    bridgePath,
    indexHtmlPath,
    backupSpaPath: state.backupSpaPath,
    extractedFiles,
    removedLegacySpicetifyTag: hadLegacyTag,
    hasSpicetify,
  };
}

/**
 * Cleanly removes Spotify MCP injection.
 * - Standalone mode: restores factory xpui.spa from backup and deletes Apps/xpui/.
 * - Coexist mode: strips only our 1-line marker from index.html and removes spotify-mcp-bridge.js.
 */
export function uninstallPatch(options = {}) {
  const appsDir = options.appsDir || detectSpotifyAppsDir();
  const backupsDir = options.backupsDir || BACKUPS_DIR;
  const stateFile = options.stateFile || PATCH_STATE_FILE;
  const savedState = loadPatchState(stateFile);

  if (!appsDir || !fs.existsSync(appsDir)) {
    clearPatchState(stateFile);
    return { ok: true, mode: 'missing_spotify', restoredSpa: false, removedBridge: false };
  }

  const spaPath = path.join(appsDir, 'xpui.spa');
  const xpuiDir = path.join(appsDir, 'xpui');
  const indexHtmlPath = path.join(xpuiDir, 'index.html');
  const bridgePath = path.join(xpuiDir, BRIDGE_SCRIPT_NAME);
  const backupSpaPath = path.join(backupsDir, 'xpui.spa');

  const existingHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : '';
  const hasSpicetify = hasSpicetifyMarkers(existingHtml);

  // Standalone full restore when we unpacked xpui.spa ourselves and Spicetify isn't using xpui/
  if (savedState?.mode === 'standalone' && !hasSpicetify && fs.existsSync(backupSpaPath)) {
    fs.copyFileSync(backupSpaPath, spaPath);
    if (fs.existsSync(xpuiDir)) {
      try {
        fs.rmSync(xpuiDir, { recursive: true, force: true });
      } catch (err) {
        if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
          throw new Error(
            `Restored xpui.spa, but Spotify holds a lock on "${xpuiDir}". Close Spotify Desktop and delete it manually or re-run uninstall.`
          );
        }
        throw err;
      }
    }
    clearPatchState(stateFile);
    return {
      ok: true,
      mode: 'standalone',
      restoredSpa: true,
      removedBridge: true,
      spaPath,
    };
  }

  // Coexist (or no backup): surgically remove only our marker + bridge script
  let removedMarker = false;
  if (fs.existsSync(indexHtmlPath)) {
    const cleaned = stripInjectedTags(existingHtml, { stripLegacy: false });
    if (cleaned !== existingHtml) {
      fs.writeFileSync(indexHtmlPath, cleaned, 'utf8');
      removedMarker = true;
    }
  }

  let removedBridge = false;
  if (fs.existsSync(bridgePath)) {
    fs.unlinkSync(bridgePath);
    removedBridge = true;
  }

  clearPatchState(stateFile);
  return {
    ok: true,
    mode: hasSpicetify ? 'coexist' : 'surgical',
    restoredSpa: false,
    removedMarker,
    removedBridge,
  };
}

/**
 * Non-destructive startup self-heal: if the user previously installed Spotify MCP and a
 * Spotify client auto-update (or `spicetify apply`) wiped our 1-line injection, re-apply it.
 * Never throws fatal errors on startup (returns structured result for stderr logging).
 */
export function autoHealPatch(options) {
  try {
    const rendered = options.bridgeSrcPath && options.config
      ? renderBridgeScript(options.bridgeSrcPath, options.config)
      : null;
    const expectedBridgeHash = rendered ? sha256Buffer(Buffer.from(rendered, 'utf8')) : null;
    const status = inspectPatchStatus({ ...options, expectedBridgeHash });

    if (!status.found || !status.savedState || !status.needsHeal) {
      return { healed: false, status };
    }

    const res = installPatch(options);
    return {
      healed: true,
      reason: status.reason,
      result: res,
      status: inspectPatchStatus({ ...options, expectedBridgeHash }),
    };
  } catch (err) {
    return {
      healed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Re-export CONFIG_DIR for convenience in tests
export { CONFIG_DIR };
