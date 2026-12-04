import { spawn, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '..', 'codex-exec.config.json');

const BUILTIN_DEFAULTS = {
  askPerSession: true,
  roles: {
    impl: {
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      fast: false,
      sandbox: 'workspace-write',
      ephemeral: false,
    },
    review: {
      model: 'gpt-6.2-astra',
      reasoningEffort: 'high',
      fast: false,
      sandbox: 'read-only',
      ephemeral: true,
    },
  },
};

function loadConfig(configPathOverride) {
  const configPath = configPathOverride || process.env.CODEX_EXEC_CONFIG || DEFAULT_CONFIG_PATH;
  const merged = {
    askPerSession: BUILTIN_DEFAULTS.askPerSession,
    roles: {
      impl: { ...BUILTIN_DEFAULTS.roles.impl },
      review: { ...BUILTIN_DEFAULTS.roles.review },
    },
  };

  if (fs.existsSync(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (typeof raw.askPerSession === 'boolean') {
        merged.askPerSession = raw.askPerSession;
      }
      if (raw.roles && typeof raw.roles === 'object') {
        for (const [roleName, roleCfg] of Object.entries(raw.roles)) {
          if (roleCfg && typeof roleCfg === 'object') {
            merged.roles[roleName] = {
              ...(merged.roles[roleName] || {}),
              ...roleCfg,
            };
          }
        }
      }
      return { config: merged, configPath, loadedFromFile: true };
    } catch (err) {
      console.error(`Error: Failed to parse config file ${configPath}: ${err.message}`);
      process.exit(2);
    }
  }

  return { config: merged, configPath, loadedFromFile: false };
}

function resolveCodexJs() {
  if (process.env.CODEX_JS_PATH && fs.existsSync(process.env.CODEX_JS_PATH)) {
    return process.env.CODEX_JS_PATH;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  }

  try {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const globalRoot = execFileSync(npmCmd, ['root', '-g'], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
    if (globalRoot) {
      candidates.push(path.join(globalRoot, '@openai', 'codex', 'bin', 'codex.js'));
    }
  } catch {
    // Ignore fallback lookup errors
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  console.error('Error: Could not find @openai/codex global installation. Run: npm.cmd install -g @openai/codex');
  process.exit(2);
}

const EXEC_ONLY_VALUE_FLAGS = new Set([
  '-s',
  '--sandbox',
  '-C',
  '--cd',
  '--add-dir',
  '-p',
  '--profile',
  '--local-provider',
  '--color',
]);
const EXEC_ONLY_BOOL_FLAGS = new Set(['--oss', '--approve-for-me']);
const GLOBAL_APPROVAL_FLAGS = new Set(['-a', '--ask-for-approval']);
const SUBCOMMANDS = new Set(['resume', 'fork']);

function runCheckStep(codexJs, stepArgs) {
  const res = spawnSync(process.execPath, [codexJs, ...stepArgs], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('WARNING: proceeding, even though we could not create PATH aliases'))
    .join(' | ')
    .trim();
  if (res.status !== 0) {
    const err = new Error(combined || `Exited with code ${res.status}`);
    throw err;
  }
  return combined;
}

const args = process.argv.slice(2);
if (args.includes('--self-check')) {
  const resolved = resolveCodexJs();
  console.log(`OK: Found Codex CLI entrypoint at ${resolved}`);
  try {
    const version = runCheckStep(resolved, ['--version']);
    console.log(`OK: Version -> ${version}`);
  } catch (err) {
    console.error('Error: Codex native binary failed to run --version:', err.stderr?.toString()?.trim() || err.message);
    process.exit(1);
  }
  try {
    const loginOut = runCheckStep(resolved, ['login', 'status']);
    console.log(`OK: Auth -> ${loginOut}`);
  } catch (err) {
    const detail = (err.stderr?.toString() || err.stdout?.toString() || err.message || '').trim();
    if (/os error 5|Access is denied|拒绝访问/i.test(detail)) {
      console.error(`Error: Sandbox blocked access to ~/.codex (${detail}). Re-run with BypassSandbox: true.`);
      process.exit(3);
    }
    console.error(`Error: Codex login check failed (${detail}). Run: codex.cmd login`);
    process.exit(1);
  }
  process.exit(0);
}

let promptFile = null;
let inlinePrompt = null;
let dryRun = false;
let showConfig = false;
let configFileOverride = null;
let roleName = 'impl';
let explicitEffort = null;
let explicitFast = null;
let explicitNoEphemeral = false;
let hasEphemeralFlag = false;
let approvalValue = null;
let hasSandboxFlag = false;
let hasModelFlag = false;
let hasReasoningEffortConfig = false;
let hasServiceTierConfig = false;
let outputLastMessagePath = null;

const execPrefixArgs = [];
const subcmdAndRestArgs = [];
let seenSubcommand = null;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];

  if (arg === '--prompt-file' && i + 1 < args.length) {
    promptFile = args[++i];
    continue;
  }
  if (arg.startsWith('--prompt-file=')) {
    promptFile = arg.slice('--prompt-file='.length);
    continue;
  }
  if (arg === '--prompt' && i + 1 < args.length) {
    inlinePrompt = args[++i];
    continue;
  }
  if (arg.startsWith('--prompt=')) {
    inlinePrompt = arg.slice('--prompt='.length);
    continue;
  }
  if (arg === '--config-file' && i + 1 < args.length) {
    configFileOverride = args[++i];
    continue;
  }
  if (arg.startsWith('--config-file=')) {
    configFileOverride = arg.slice('--config-file='.length);
    continue;
  }
  if (arg === '--role' && i + 1 < args.length) {
    roleName = args[++i];
    continue;
  }
  if (arg.startsWith('--role=')) {
    roleName = arg.slice('--role='.length);
    continue;
  }
  if (arg === '--effort' && i + 1 < args.length) {
    explicitEffort = args[++i];
    continue;
  }
  if (arg.startsWith('--effort=')) {
    explicitEffort = arg.slice('--effort='.length);
    continue;
  }
  if (arg === '--fast') {
    explicitFast = true;
    continue;
  }
  if (arg === '--no-fast') {
    explicitFast = false;
    continue;
  }
  if (arg === '--no-ephemeral') {
    explicitNoEphemeral = true;
    continue;
  }
  if (arg === '--show-config') {
    showConfig = true;
    continue;
  }
  if (arg === '--dry-run') {
    dryRun = true;
    continue;
  }

  if (GLOBAL_APPROVAL_FLAGS.has(arg) && i + 1 < args.length) {
    approvalValue = args[++i];
    continue;
  }
  if (arg.startsWith('--ask-for-approval=')) {
    approvalValue = arg.slice('--ask-for-approval='.length);
    continue;
  }

  if (!seenSubcommand && SUBCOMMANDS.has(arg)) {
    seenSubcommand = arg;
    subcmdAndRestArgs.push(arg);
    continue;
  }

  // Hoist exec-level flags before `resume` / `fork` so parameter order never breaks codex-cli
  if (EXEC_ONLY_VALUE_FLAGS.has(arg) && i + 1 < args.length) {
    if (arg === '-s' || arg === '--sandbox') hasSandboxFlag = true;
    execPrefixArgs.push(arg, args[++i]);
    continue;
  }
  const eqIdx = arg.indexOf('=');
  if (eqIdx > 0 && EXEC_ONLY_VALUE_FLAGS.has(arg.slice(0, eqIdx))) {
    if (arg.startsWith('--sandbox=') || arg.startsWith('-s=')) hasSandboxFlag = true;
    execPrefixArgs.push(arg);
    continue;
  }
  if (EXEC_ONLY_BOOL_FLAGS.has(arg)) {
    execPrefixArgs.push(arg);
    continue;
  }

  if (arg === '--ephemeral') {
    hasEphemeralFlag = true;
  }

  if ((arg === '-m' || arg === '--model') && i + 1 < args.length) {
    hasModelFlag = true;
  } else if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
    hasModelFlag = true;
  }
  if ((arg === '-c' || arg === '--config') && i + 1 < args.length && /^model_reasoning_effort\s*=/.test(args[i + 1])) {
    hasReasoningEffortConfig = true;
  } else if (arg.startsWith('--config=model_reasoning_effort=') || arg.startsWith('-c=model_reasoning_effort=')) {
    hasReasoningEffortConfig = true;
  }
  if ((arg === '-c' || arg === '--config') && i + 1 < args.length && /^service_tier\s*=/.test(args[i + 1])) {
    hasServiceTierConfig = true;
  } else if (arg.startsWith('--config=service_tier=') || arg.startsWith('-c=service_tier=')) {
    hasServiceTierConfig = true;
  }

  if ((arg === '-o' || arg === '--output-last-message') && i + 1 < args.length) {
    outputLastMessagePath = args[i + 1];
    const targetBucket = seenSubcommand ? subcmdAndRestArgs : execPrefixArgs;
    targetBucket.push(arg, args[++i]);
    continue;
  }
  if (arg.startsWith('--output-last-message=')) {
    outputLastMessagePath = arg.slice('--output-last-message='.length);
  }

  if (seenSubcommand) {
    subcmdAndRestArgs.push(arg);
  } else {
    execPrefixArgs.push(arg);
  }
}

const { config, configPath, loadedFromFile } = loadConfig(configFileOverride);
if (showConfig) {
  console.log(JSON.stringify({ configPath, loadedFromFile, config }, null, 2));
  process.exit(0);
}

const roleCfg = config.roles[roleName];
if (!roleCfg) {
  console.error(`Error: Unknown --role "${roleName}". Available roles: ${Object.keys(config.roles).join(', ')}`);
  process.exit(2);
}

// Apply role defaults unless caller explicitly overrode them
if (!hasSandboxFlag && roleCfg.sandbox) {
  execPrefixArgs.unshift('-s', roleCfg.sandbox);
}
if (!seenSubcommand && roleCfg.ephemeral && !hasEphemeralFlag && !explicitNoEphemeral) {
  execPrefixArgs.push('--ephemeral');
}
if (explicitEffort) {
  execPrefixArgs.unshift('-c', `model_reasoning_effort="${explicitEffort}"`);
  hasReasoningEffortConfig = true;
}
if (!hasReasoningEffortConfig && roleCfg.reasoningEffort) {
  execPrefixArgs.unshift('-c', `model_reasoning_effort="${roleCfg.reasoningEffort}"`);
}
const enableFast = explicitFast !== null ? explicitFast : Boolean(roleCfg.fast);
if (!hasServiceTierConfig && enableFast) {
  execPrefixArgs.unshift('-c', 'service_tier="fast"');
}
if (!hasModelFlag && roleCfg.model) {
  execPrefixArgs.unshift('-m', roleCfg.model);
}

const promptText = promptFile
  ? fs.readFileSync(promptFile, 'utf8')
  : (inlinePrompt ?? '');

if (!promptText.trim()) {
  console.error(
    'Usage:\n' +
      '  Implement:   node codex-run.mjs --role impl [-m <model>] [--effort <level>] [-o <last-msg.md>] --prompt-file <task.md>\n' +
      '  Review:      node codex-run.mjs --role review [-m <model>] [--effort <level>] [-o <last-msg.md>] --prompt-file <review.md>\n' +
      '  Resume:      node codex-run.mjs --role impl resume <SESSION_ID|--last> [-o <last-msg.md>] --prompt-file <rework.md>\n' +
      '  Show config: node codex-run.mjs --show-config\n' +
      '  Self-check:  node codex-run.mjs --self-check'
  );
  process.exit(2);
}

if (outputLastMessagePath) {
  fs.mkdirSync(path.dirname(path.resolve(outputLastMessagePath)), { recursive: true });
}

// Default to `-a never` so non-interactive background runs never block on approval prompts,
// while still strictly enforcing the `-s` sandbox policy.
const finalArgs = [
  '-a',
  approvalValue ?? 'never',
  'exec',
  ...execPrefixArgs,
  ...subcmdAndRestArgs,
  // Pass '-' so Codex reads UTF-8 prompt from stdin, then immediately send EOF
  // so non-interactive background shells never hang waiting on open stdin pipes.
  '-',
];

const codexJs = resolveCodexJs();
if (dryRun) {
  console.log(
    JSON.stringify(
      {
        codexJs,
        role: roleName,
        configPath,
        loadedFromFile,
        finalArgs,
        promptBytes: Buffer.byteLength(promptText, 'utf8'),
      },
      null,
      2
    )
  );
  process.exit(0);
}

const child = spawn(process.execPath, [codexJs, ...finalArgs], {
  stdio: ['pipe', 'inherit', 'inherit'],
  windowsHide: true,
});

let childExited = false;
function terminateChildTree(signal) {
  if (childExited || !child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('close', () => process.exit(130));
  } else {
    child.kill(signal);
  }
}

process.on('SIGINT', () => terminateChildTree('SIGINT'));
process.on('SIGTERM', () => terminateChildTree('SIGTERM'));

child.stdin.end(promptText, 'utf8');

child.on('error', (err) => {
  console.error('Failed to spawn Codex CLI:', err);
  process.exit(1);
});

child.on('exit', (code) => {
  childExited = true;
  process.exit(code ?? 1);
});
