import fs from 'node:fs';
import path from 'node:path';

export interface HealthStatus {
  consecutiveFailures: number;
  authPaused: boolean;
  lastError?: string;
  lastStatusCode?: number;
  lastSuccessAt?: string;
  lastFailureAt?: string;
}

const DEFAULT_HEALTH: HealthStatus = {
  consecutiveFailures: 0,
  authPaused: false,
};

export class HealthMonitor {
  readonly healthPath: string;
  readonly logPath: string;

  constructor(pluginDataDir: string) {
    this.healthPath = path.join(pluginDataDir, 'health.json');
    this.logPath = path.join(pluginDataDir, 'logs', 'langfuse.log');
  }

  read(): HealthStatus {
    try {
      if (!fs.existsSync(this.healthPath)) return { ...DEFAULT_HEALTH };
      const parsed = JSON.parse(fs.readFileSync(this.healthPath, 'utf8')) as Partial<HealthStatus>;
      return {
        consecutiveFailures: parsed.consecutiveFailures ?? 0,
        authPaused: Boolean(parsed.authPaused),
        lastError: parsed.lastError,
        lastStatusCode: parsed.lastStatusCode,
        lastSuccessAt: parsed.lastSuccessAt,
        lastFailureAt: parsed.lastFailureAt,
      };
    } catch {
      return { ...DEFAULT_HEALTH };
    }
  }

  private write(status: HealthStatus): void {
    fs.mkdirSync(path.dirname(this.healthPath), { recursive: true });
    const tmp = `${this.healthPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2), 'utf8');
    fs.renameSync(tmp, this.healthPath);
  }

  recordSuccess(): void {
    this.write({
      consecutiveFailures: 0,
      authPaused: false,
      lastSuccessAt: new Date().toISOString(),
    });
  }

  recordFailure(errorMessage: string, statusCode?: number, authError = false): HealthStatus {
    const prev = this.read();
    const next: HealthStatus = {
      ...prev,
      consecutiveFailures: prev.consecutiveFailures + 1,
      authPaused: authError ? true : prev.authPaused,
      lastError: errorMessage,
      lastStatusCode: statusCode,
      lastFailureAt: new Date().toISOString(),
    };
    this.write(next);
    return next;
  }

  log(level: 'INFO' | 'WARN' | 'ERROR', message: string): void {
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      if (fs.existsSync(this.logPath)) {
        const size = fs.statSync(this.logPath).size;
        if (size > 5 * 1024 * 1024) {
          const b2 = `${this.logPath}.2`;
          const b1 = `${this.logPath}.1`;
          fs.rmSync(b2, { force: true });
          if (fs.existsSync(b1)) fs.renameSync(b1, b2);
          fs.renameSync(this.logPath, b1);
        }
      }
      const line = `${new Date().toISOString()} [${level}] ${message}\n`;
      fs.appendFileSync(this.logPath, line, 'utf8');
    } catch {
      // Never fail agent loop due to logging
    }
  }
}
