import { z } from 'zod';

export const LANGFUSE_ENV_REGEX = /^[a-z0-9-_]{1,40}$/;

export const CustomRedactionRuleSchema = z.object({
  pattern: z.string().min(1),
  replacement: z.string().default('[REDACTED_CUSTOM]'),
});

export const ConfigSchema = z.object({
  enabled: z.boolean().default(true),
  public_key: z.string().optional(),
  secret_key: z.string().optional(),
  base_url: z.string().url().default('https://cloud.langfuse.com'),
  environment: z
    .string()
    .regex(LANGFUSE_ENV_REGEX, 'environment must match ^[a-z0-9-_]{1,40}$')
    .optional(),
  user_id: z.string().optional(),
  user_id_strategy: z
    .enum(['explicit', 'git_email_or_os', 'os'])
    .default('git_email_or_os'),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.string()).default({}),
  max_history_chars: z.number().int().positive().default(200_000),
  max_tool_output_chars: z.number().int().positive().default(32_768),
  max_skill_doc_chars: z.number().int().positive().default(65_536),
  trace_reasoning_span: z.boolean().default(true),
  trace_subagents: z.boolean().default(true),
  exclude_workspaces: z.array(z.string()).default([]),
  redaction: z
    .object({
      enabled: z.boolean().default(true),
      custom_patterns: z.array(CustomRedactionRuleSchema).default([]),
    })
    .default({ enabled: true, custom_patterns: [] }),
  alerts: z
    .object({
      enabled: z.boolean().default(true),
      failure_threshold: z.number().int().min(1).default(3),
    })
    .default({ enabled: true, failure_threshold: 3 }),
  queue: z
    .object({
      max_age_days: z.number().positive().default(7),
      max_bytes: z.number().int().positive().default(50 * 1024 * 1024),
      drain_batch_size: z.number().int().min(1).default(10),
      backoff_seconds: z.array(z.number().int().positive()).default([30, 120, 300, 900]),
    })
    .default({
      max_age_days: 7,
      max_bytes: 50 * 1024 * 1024,
      drain_batch_size: 10,
      backoff_seconds: [30, 120, 300, 900],
    }),
  dry_run: z.boolean().default(false),
  fail_on_error: z.boolean().default(false),
});

/**
 * Only non-routing fields are allowed in workspace-level `.agents/langfuse.json`
 * so an untrusted repository cannot redirect traces or inject credentials.
 */
export const WorkspaceConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    environment: z.string().regex(LANGFUSE_ENV_REGEX).optional(),
    tags: z.array(z.string()).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    exclude_workspaces: z.array(z.string()).optional(),
    trace_reasoning_span: z.boolean().optional(),
    trace_subagents: z.boolean().optional(),
    max_history_chars: z.number().int().positive().optional(),
    max_tool_output_chars: z.number().int().positive().optional(),
    max_skill_doc_chars: z.number().int().positive().optional(),
  })
  .strict();

export type PluginConfig = z.infer<typeof ConfigSchema>;
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;
