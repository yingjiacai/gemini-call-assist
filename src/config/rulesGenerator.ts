import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Writes the user-controlled workspace AGENTS.md verbatim (or deletes it if user cleared it).
 * Zero hidden instructions!
 */
export function syncIsolatedWorkspace(workspaceDir: string, workspaceAgentsMd: string): void {
  fs.mkdirSync(path.join(workspaceDir, 'call_logs'), { recursive: true });
  const gitDir = path.join(workspaceDir, '.git');
  if (!fs.existsSync(gitDir)) {
    try {
      execFileSync('git', ['init', workspaceDir], { stdio: 'ignore' });
    } catch {
      fs.mkdirSync(gitDir, { recursive: true });
    }
  }
  const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
  if (workspaceAgentsMd.trim().length > 0) {
    fs.writeFileSync(agentsMdPath, workspaceAgentsMd.trim() + '\n', 'utf8');
  } else if (fs.existsSync(agentsMdPath)) {
    fs.unlinkSync(agentsMdPath);
  }
}
