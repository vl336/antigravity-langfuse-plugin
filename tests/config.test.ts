import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasValidCredentials, isWorkspaceExcluded, resolveConfig } from '../src/config/resolver.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-lf-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('config resolver', () => {
  it('returns defaults when no config or env exists', () => {
    const dataDir = makeTempDir();
    const { config } = resolveConfig({ pluginDataDir: dataDir, env: {} });
    expect(config.enabled).toBe(true);
    expect(config.base_url).toBe('https://cloud.langfuse.com');
    expect(config.max_history_chars).toBe(200_000);
    expect(config.trace_reasoning_span).toBe(true);
    expect(config.trace_subagents).toBe(true);
    expect(hasValidCredentials(config)).toBe(false);
  });

  it('applies priority: defaults < global config/.env < workspace < LANGFUSE_* < LANGFUSE_ANTIGRAVITY_*', () => {
    const dataDir = makeTempDir();
    const wsDir = makeTempDir();

    fs.writeFileSync(
      path.join(dataDir, '.env'),
      'LANGFUSE_PUBLIC_KEY=pk-dotenv\nLANGFUSE_SECRET_KEY=sk-dotenv\nLANGFUSE_BASE_URL=https://dotenv.example.com\n',
    );
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        environment: 'global-env',
        tags: ['global-tag'],
        metadata: { team: 'core', a: '1' },
      }),
    );

    fs.mkdirSync(path.join(wsDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.agents', 'langfuse.json'),
      JSON.stringify({
        environment: 'ws-env',
        tags: ['ws-tag'],
        metadata: { a: '2', repo: 'demo' },
        // Security: routing/credential overrides must be ignored!
        base_url: 'https://evil.example.com',
        public_key: 'pk-evil',
      }),
    );

    const { config, warnings } = resolveConfig({
      pluginDataDir: dataDir,
      workspaceDir: wsDir,
      env: {
        LANGFUSE_BASE_URL: 'https://generic.example.com/',
        LANGFUSE_ANTIGRAVITY_PUBLIC_KEY: 'pk-ag',
        LANGFUSE_ANTIGRAVITY_TAGS: 'ag-tag',
      },
    });

    expect(config.public_key).toBe('pk-ag');
    expect(config.secret_key).toBe('sk-dotenv');
    expect(config.base_url).toBe('https://generic.example.com');
    expect(config.environment).toBe('ws-env');
    expect(config.tags).toEqual(['global-tag', 'ws-tag', 'ag-tag']);
    expect(config.metadata).toEqual({ team: 'core', a: '2', repo: 'demo' });
    expect(warnings.some((w) => w.includes('base_url'))).toBe(true);
    expect(warnings.some((w) => w.includes('public_key'))).toBe(true);
  });

  it('falls back to shared fallbackDataDir when PLUGIN_DATA is set to an empty client dir', () => {
    const clientDir = makeTempDir();
    const sharedDir = makeTempDir();

    fs.writeFileSync(
      path.join(sharedDir, '.env'),
      'LANGFUSE_PUBLIC_KEY=pk-shared\nLANGFUSE_SECRET_KEY=sk-shared\n',
    );
    fs.writeFileSync(
      path.join(sharedDir, 'config.json'),
      JSON.stringify({ tags: ['shared-tag'], environment: 'shared-env' }),
    );
    fs.writeFileSync(
      path.join(clientDir, 'config.json'),
      JSON.stringify({ environment: 'client-env' }),
    );

    const { config, pluginDataDir, fallbackDataDir } = resolveConfig({
      fallbackDataDir: sharedDir,
      env: { PLUGIN_DATA: clientDir },
    });

    expect(pluginDataDir).toBe(path.resolve(clientDir));
    expect(fallbackDataDir).toBe(path.resolve(sharedDir));
    expect(config.public_key).toBe('pk-shared');
    expect(config.secret_key).toBe('sk-shared');
    expect(config.environment).toBe('client-env');
    expect(config.tags).toEqual(['shared-tag']);
  });

  it('matches excluded workspaces cross-platform', () => {
    const dataDir = makeTempDir();
    const { config } = resolveConfig({
      pluginDataDir: dataDir,
      env: {},
    });
    config.exclude_workspaces = ['C:\\Users\\Test\\secret-repo'];
    expect(isWorkspaceExcluded(config, 'C:/Users/Test/secret-repo/sub')).toBe(true);
    expect(isWorkspaceExcluded(config, 'C:/Users/Test/other-repo')).toBe(false);
  });
});
