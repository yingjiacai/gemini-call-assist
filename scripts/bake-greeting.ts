import path from 'node:path';
import { ConfigStore, renderPromptTemplate } from '../src/config/schema.ts';
import { syncIsolatedWorkspace } from '../src/config/rulesGenerator.ts';
import { GreetingBaker } from '../src/agy/greetingBaker.ts';

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const runtimeDir = path.join(repoRoot, 'runtime');
  const workspaceDir = path.join(runtimeDir, 'agy-workspace');

  const configStore = new ConfigStore(runtimeDir);
  const cfg = configStore.get();

  const argv = process.argv.slice(2);
  let greetingText = cfg.greetingText;
  let bakePromptTemplate = cfg.bakePromptTemplate;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--text' && argv[i + 1]) {
      greetingText = argv[++i];
    } else if (argv[i] === '--prompt' && argv[i + 1]) {
      bakePromptTemplate = argv[++i];
    }
  }

  syncIsolatedWorkspace(workspaceDir, cfg.workspaceAgentsMd);
  const baker = new GreetingBaker(repoRoot, runtimeDir, workspaceDir);

  const renderedPrompt = renderPromptTemplate(bakePromptTemplate, {
    greetingText: greetingText.trim(),
  });

  console.log('============================================================');
  console.log('🎙️ 正在使用 Gemini Live 原声合成并内录开场白 (greeting.wav)');
  console.log(`🤖 模型 / 音色 / 语速: ${cfg.model} · ${cfg.voicePersona} · ${cfg.voiceSpeed}x`);
  console.log(`📝 台词: ${greetingText}`);
  console.log(`📜 实际发送 Prompt: ${renderedPrompt}`);
  console.log('============================================================');

  const status = await baker.bake(
    {
      greetingText,
      bakePromptTemplate,
      model: cfg.model,
      voicePersona: cfg.voicePersona,
      voiceSpeed: cfg.voiceSpeed,
    },
    (ev) => {
      if (ev.stage) {
        console.log(`⏳ ${ev.stage}`);
      }
    }
  );

  console.log('============================================================');
  console.log(
    `🎉 录制完成！时长=${status.durationSec}s · 音色=${status.bakedVoicePersona} (${status.bakedVoiceSpeed}x)`
  );
  console.log(`💾 文件路径: ${baker.getWavPath()}`);
  console.log('============================================================');
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error('❌ 录制开场白失败:', err);
    process.exit(1);
  });
