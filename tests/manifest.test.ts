import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled',
]);

describe('plugin manifests', () => {
  it('plugin.json contains only allowed Antigravity fields', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    for (const key of Object.keys(parsed)) {
      expect(ALLOWED_PLUGIN_JSON_KEYS.has(key)).toBe(true);
    }

    expect(parsed.name).toBe('antigravity-langfuse');
    expect(typeof parsed.version).toBe('string');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(parsed.version).toBe(pkg.version);
    expect(Array.isArray(parsed.suggestedPrompts)).toBe(true);
    expect((parsed.suggestedPrompts as unknown[]).length).toBeLessThanOrEqual(3);
  });

  it('hooks.json defines SessionStart and Stop handlers pointing to dist/index.mjs', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'hooks.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, Record<string, unknown[]>>;
    const spec = parsed['antigravity-langfuse'];
    expect(spec).toBeDefined();
    expect(Array.isArray(spec?.SessionStart)).toBe(true);
    expect(Array.isArray(spec?.Stop)).toBe(true);

    const stopHandlers = spec?.Stop as Array<{ type?: string; command?: string; timeout?: number }>;
    expect(stopHandlers[0]?.command).toContain('dist/index.mjs hook');
    expect(stopHandlers[0]?.timeout).toBeLessThanOrEqual(10);
  });
});
