import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Prevents Windows from entering automatic sleep while the assistant is ARMED.
 * Prefers the precompiled native AudioBridge.exe `keep-awake` helper (instant startup,
 * zero csc.exe overhead, stdin-EOF auto-exit so a Node crash can never leak a wake lock).
 * Falls back to a stdin-bound PowerShell holder if AudioBridge.exe is unavailable.
 */
export class PowerGuard {
  private proc: ChildProcess | null = null;
  private readonly audioBridgeExe?: string;

  constructor(audioBridgeExe?: string) {
    this.audioBridgeExe = audioBridgeExe;
  }

  public acquire(): void {
    if (process.platform !== 'win32' || this.proc) {
      return;
    }

    if (this.audioBridgeExe && fs.existsSync(this.audioBridgeExe)) {
      this.proc = spawn(this.audioBridgeExe, ['keep-awake'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
    } else {
      const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class SleepUtil {
  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint esFlags);
}
"@
[SleepUtil]::SetThreadExecutionState(0x80000001) | Out-Null
try {
  while ($null -ne [Console]::In.ReadLine()) { }
} finally {
  [SleepUtil]::SetThreadExecutionState(0x80000000) | Out-Null
}
`.trim();

      this.proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }
      );
    }

    const spawned = this.proc;
    spawned.on('error', () => {
      if (this.proc === spawned) {
        this.proc = null;
      }
    });
    spawned.on('exit', () => {
      if (this.proc === spawned) {
        this.proc = null;
      }
    });
  }

  public release(): void {
    if (this.proc) {
      const target = this.proc;
      this.proc = null;
      try {
        target.stdin?.end('stop\n');
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!target.killed && target.exitCode === null) {
          try {
            target.kill();
          } catch {
            // ignore
          }
        }
      }, 400).unref();
    }
  }

  public isActive(): boolean {
    return this.proc !== null;
  }
}
