import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigSchema,
  LANGFUSE_ENV_REGEX,
  WorkspaceConfigSchema,
  type PluginConfig,
} from './schema.js';

export interface ResolveConfigOptions {
  pluginDataDir?: string;
  fallbackDataDir?: string | false;
  workspaceDir?: string;
  env?: Record<string, string | undefined>;
}

export function getDefaultPluginDataDir(): string {
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'antigravity-langfuse');
}

export function resolvePluginDataDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.PLUGIN_DATA?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  return getDefaultPluginDataDir();
}

export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) {
      out[key] = val;
    }
  }
  return out;
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseBoolEnv(val: string | undefined): boolean | undefined {
  if (val === undefined) return undefined;
  const norm = val.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return undefined;
}

function parseTagsEnv(val: string | undefined): string[] | undefined {
  if (!val) return undefined;
  const tags = val
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  return tags.length > 0 ? tags : undefined;
}

function mergeTags(base: unknown, extra: unknown): string[] {
  const a = Array.isArray(base) ? base.filter((x): x is string => typeof x === 'string') : [];
  const b = Array.isArray(extra) ? extra.filter((x): x is string => typeof x === 'string') : [];
  return Array.from(new Set([...a, ...b]));
}

function mergeRecords(base: unknown, extra: unknown): Record<string, string> {
  const a =
    base && typeof base === 'object' && !Array.isArray(base)
      ? (base as Record<string, string>)
      : {};
  const b =
    extra && typeof extra === 'object' && !Array.isArray(extra)
      ? (extra as Record<string, string>)
      : {};
  return { ...a, ...b };
}

export function sanitizeEnvironmentName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40);
  if (!cleaned || !LANGFUSE_ENV_REGEX.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

export function resolveConfig(options: ResolveConfigOptions = {}): {
  config: PluginConfig;
  pluginDataDir: string;
  fallbackDataDir?: string;
  warnings: string[];
} {
  const baseEnv = options.env ?? process.env;
  const pluginDataDir = options.pluginDataDir
    ? path.resolve(options.pluginDataDir)
    : resolvePluginDataDir(baseEnv);
  const warnings: string[] = [];

  // Determine shared fallback dir (~/.gemini/config/plugin-data/antigravity-langfuse)
  // When options.pluginDataDir is explicitly passed (e.g. unit tests), skip host fallback unless explicitly provided.
  let fallbackDataDir: string | undefined;
  if (options.fallbackDataDir === false) {
    fallbackDataDir = undefined;
  } else if (typeof options.fallbackDataDir === 'string') {
    fallbackDataDir = path.resolve(options.fallbackDataDir);
  } else if (!options.pluginDataDir) {
    const defDir = getDefaultPluginDataDir();
    if (path.resolve(defDir) !== path.resolve(pluginDataDir)) {
      fallbackDataDir = defDir;
    }
  }

  // 1. Load .env (fallback dir < primary PLUGIN_DATA/.env < process env)
  let fallbackDotEnv: Record<string, string> = {};
  if (fallbackDataDir) {
    const fbEnvPath = path.join(fallbackDataDir, '.env');
    try {
      if (fs.existsSync(fbEnvPath)) {
        fallbackDotEnv = parseDotEnv(fs.readFileSync(fbEnvPath, 'utf8'));
      }
    } catch {
      warnings.push(`Failed to read ${fbEnvPath}`);
    }
  }

  let dotEnv: Record<string, string> = {};
  const dotEnvPath = path.join(pluginDataDir, '.env');
  try {
    if (fs.existsSync(dotEnvPath)) {
      dotEnv = parseDotEnv(fs.readFileSync(dotEnvPath, 'utf8'));
    }
  } catch {
    warnings.push(`Failed to read ${dotEnvPath}`);
  }
  const effectiveEnv: Record<string, string | undefined> = {
    ...fallbackDotEnv,
    ...dotEnv,
    ...baseEnv,
  };

  // 2. Global config.json (fallback dir < primary PLUGIN_DATA/config.json)
  const fallbackRaw = fallbackDataDir
    ? (readJsonSafe(path.join(fallbackDataDir, 'config.json')) ?? {})
    : {};
  const globalRaw = readJsonSafe(path.join(pluginDataDir, 'config.json')) ?? {};
  const merged: Record<string, unknown> = { ...fallbackRaw, ...globalRaw };

  // 3. Workspace <workspace>/.agents/langfuse.json (safe non-routing fields only)
  if (options.workspaceDir) {
    const wsConfigPath = path.join(options.workspaceDir, '.agents', 'langfuse.json');
    const wsRaw = readJsonSafe(wsConfigPath);
    if (wsRaw) {
      // Strip any forbidden routing/credential keys before strict validation
      const forbiddenKeys = ['public_key', 'secret_key', 'base_url', 'user_id'];
      for (const fk of forbiddenKeys) {
        if (fk in wsRaw) {
          warnings.push(`Ignored forbidden key "${fk}" in workspace config ${wsConfigPath}`);
          delete wsRaw[fk];
        }
      }
      const parsedWs = WorkspaceConfigSchema.safeParse(wsRaw);
      if (parsedWs.success) {
        const ws = parsedWs.data;
        if (ws.enabled !== undefined) merged.enabled = ws.enabled;
        if (ws.environment !== undefined) merged.environment = ws.environment;
        if (ws.tags !== undefined) merged.tags = mergeTags(merged.tags, ws.tags);
        if (ws.metadata !== undefined) merged.metadata = mergeRecords(merged.metadata, ws.metadata);
        if (ws.exclude_workspaces !== undefined) {
          merged.exclude_workspaces = mergeTags(merged.exclude_workspaces, ws.exclude_workspaces);
        }
        if (ws.trace_reasoning_span !== undefined) {
          merged.trace_reasoning_span = ws.trace_reasoning_span;
        }
        if (ws.trace_subagents !== undefined) {
          merged.trace_subagents = ws.trace_subagents;
        }
        if (ws.max_history_chars !== undefined) {
          merged.max_history_chars = ws.max_history_chars;
        }
        if (ws.max_tool_output_chars !== undefined) {
          merged.max_tool_output_chars = ws.max_tool_output_chars;
        }
        if (ws.max_skill_doc_chars !== undefined) {
          merged.max_skill_doc_chars = ws.max_skill_doc_chars;
        }
      } else {
        warnings.push(`Invalid workspace config at ${wsConfigPath}: ${parsedWs.error.message}`);
      }
    }
  }

  // 4. Generic LANGFUSE_* env vars
  if (effectiveEnv.LANGFUSE_PUBLIC_KEY) merged.public_key = effectiveEnv.LANGFUSE_PUBLIC_KEY;
  if (effectiveEnv.LANGFUSE_SECRET_KEY) merged.secret_key = effectiveEnv.LANGFUSE_SECRET_KEY;
  const genericUrl = effectiveEnv.LANGFUSE_BASE_URL || effectiveEnv.LANGFUSE_HOST;
  if (genericUrl) merged.base_url = genericUrl;
  const genericEnv = sanitizeEnvironmentName(effectiveEnv.LANGFUSE_ENVIRONMENT);
  if (genericEnv) merged.environment = genericEnv;
  if (effectiveEnv.LANGFUSE_USER_ID) merged.user_id = effectiveEnv.LANGFUSE_USER_ID;
  const genericTags = parseTagsEnv(effectiveEnv.LANGFUSE_TAGS);
  if (genericTags) merged.tags = mergeTags(merged.tags, genericTags);

  // 5. Specific LANGFUSE_ANTIGRAVITY_* env vars (highest priority)
  const agEnabled = parseBoolEnv(effectiveEnv.LANGFUSE_ANTIGRAVITY_ENABLED);
  if (agEnabled !== undefined) merged.enabled = agEnabled;
  if (effectiveEnv.LANGFUSE_ANTIGRAVITY_PUBLIC_KEY) {
    merged.public_key = effectiveEnv.LANGFUSE_ANTIGRAVITY_PUBLIC_KEY;
  }
  if (effectiveEnv.LANGFUSE_ANTIGRAVITY_SECRET_KEY) {
    merged.secret_key = effectiveEnv.LANGFUSE_ANTIGRAVITY_SECRET_KEY;
  }
  if (effectiveEnv.LANGFUSE_ANTIGRAVITY_BASE_URL) {
    merged.base_url = effectiveEnv.LANGFUSE_ANTIGRAVITY_BASE_URL;
  }
  const agEnv = sanitizeEnvironmentName(effectiveEnv.LANGFUSE_ANTIGRAVITY_ENVIRONMENT);
  if (agEnv) merged.environment = agEnv;
  if (effectiveEnv.LANGFUSE_ANTIGRAVITY_USER_ID) {
    merged.user_id = effectiveEnv.LANGFUSE_ANTIGRAVITY_USER_ID;
  }
  const agTags = parseTagsEnv(effectiveEnv.LANGFUSE_ANTIGRAVITY_TAGS);
  if (agTags) merged.tags = mergeTags(merged.tags, agTags);
  const agDryRun = parseBoolEnv(effectiveEnv.LANGFUSE_ANTIGRAVITY_DRY_RUN);
  if (agDryRun !== undefined) merged.dry_run = agDryRun;

  // Normalize trailing slash on base_url
  if (typeof merged.base_url === 'string') {
    merged.base_url = merged.base_url.replace(/\/+$/, '');
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    warnings.push(`Config validation warning: ${parsed.error.message}`);
    const sanitized: Record<string, unknown> = { ...merged };
    for (const issue of parsed.error.issues) {
      const topKey = issue.path[0];
      if (typeof topKey === 'string') {
        delete sanitized[topKey];
      }
    }
    const retryParsed = ConfigSchema.safeParse(sanitized);
    return {
      config: retryParsed.success ? retryParsed.data : ConfigSchema.parse({}),
      pluginDataDir,
      fallbackDataDir,
      warnings,
    };
  }

  return {
    config: parsed.data,
    pluginDataDir,
    fallbackDataDir,
    warnings,
  };
}

export function hasValidCredentials(config: PluginConfig): boolean {
  return Boolean(config.public_key?.trim() && config.secret_key?.trim());
}

export function isWorkspaceExcluded(config: PluginConfig, workspacePath?: string): boolean {
  if (!workspacePath || config.exclude_workspaces.length === 0) {
    return false;
  }
  const normWs = path.resolve(workspacePath).replace(/\\/g, '/').toLowerCase();
  return config.exclude_workspaces.some((pattern) => {
    const normPattern = pattern.trim().replace(/\\/g, '/').toLowerCase();
    if (!normPattern) return false;
    return normWs === normPattern || normWs.startsWith(`${normPattern}/`) || normWs.includes(normPattern);
  });
}
