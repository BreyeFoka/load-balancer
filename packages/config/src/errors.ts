import type { z } from 'zod';

/** One problem with a config document, addressed by its path in the tree. */
export interface ConfigIssue {
  /** Dotted path, e.g. `pools.api.backends.0.port`. Empty for document-level errors. */
  readonly path: string;
  readonly message: string;
}

/**
 * A config document that could not be loaded.
 *
 * Carries structured issues rather than a flattened string so the UI can attach
 * each one to the right form field, while the CLI renders {@link format}.
 */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
  readonly issues: readonly ConfigIssue[];
  /** File the document came from, when it came from disk. */
  readonly source: string | undefined;

  constructor(message: string, issues: readonly ConfigIssue[], source?: string) {
    super(message);
    this.issues = issues;
    this.source = source;
  }

  static fromZod(error: z.ZodError, source?: string): ConfigError {
    const issues = error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    const label = source ? `${source} is not a valid config` : 'invalid config';
    return new ConfigError(`${label} (${issues.length} problem${issues.length === 1 ? '' : 's'})`, issues, source);
  }

  /** Multi-line, human-readable rendering for CLI output and logs. */
  format(): string {
    const lines = [this.message];
    for (const issue of this.issues) {
      lines.push(issue.path ? `  ${issue.path}: ${issue.message}` : `  ${issue.message}`);
    }
    return lines.join('\n');
  }

  toJSON() {
    return { name: this.name, message: this.message, source: this.source, issues: this.issues };
  }
}
