import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Prevents Windows from entering automatic sleep while the assistant is ARMED.
 * Uses a lightweight PowerShell background holder calling Win32 SetThreadExecutionState.
 */
export class PowerGuard {
  private proc: ChildProcess | null = null;

  public acquire(): void {
    if (process.platform !== 'win32' || this.proc) {
      return;
    }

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
  while ($true) { Start-Sleep -Seconds 30 }
} finally {
  [SleepUtil]::SetThreadExecutionState(0x80000000) | Out-Null
}
`.trim();

    this.proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      { stdio: 'ignore', windowsHide: true }
    );
    this.proc.on('exit', () => {
      this.proc = null;
    });
  }

  public release(): void {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }

  public isActive(): boolean {
    return this.proc !== null;
  }
}
