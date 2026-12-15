import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import type { Executor } from '../sandbox/executor.js';
import { sha256 } from '../sandbox/redactor.js';
import { runnerProgram } from '../sandbox/runner.js';
import { usesWorktreeCheck, worktreeCommand, type ReadChanges } from './worktree-check.js';

export function fail(code: string): never {
  throw Object.assign(new Error(code), { code });
}

// Caller-only checks share the frozen command and input set. They do not
// become part of the developer's executable verification suite.
function allChecks({ verify_presets, upstream_presets = [] }: Executor['workspace']['gatekeeper']) {
  return [...verify_presets, ...upstream_presets];
}

function required({ workspace }: Executor) {
  const { gatekeeper, trusted, enabled, presets } = workspace;
  const names = allChecks(gatekeeper);
  if (enabled === false || !trusted || !gatekeeper.enabled || !gatekeeper.verify_presets.length ||
      names.length !== new Set(names).size) fail('VERIFICATION_UNAVAILABLE');
  return names.map((name, index) => {
    const rule = presets[name];
    const upstream = index >= gatekeeper.verify_presets.length;
    if (!Object.hasOwn(presets, name) || !rule.usage.includes(upstream ? 'manual' : 'verify') ||
        (upstream && (rule.targets || rule.usage.includes('quick'))) ||
        rule.depends_on?.some(dep => !names.slice(0, index).includes(dep))) {
      fail('VERIFICATION_UNAVAILABLE');
    }
    return rule;
  });
}

// Explicit entries cover indirect scripts and configuration that a command
// name alone cannot identify. Protect direct script entry points as well.
export function entries(executor: Executor) {
  const paths = new Set<string>();
  const root = executor.guard.root;
  for (const preset of required(executor)) {
    for (const file of preset.entries ?? []) paths.add(file);
    const { cmd, args } = preset;
    if (cmd.includes('/')) {
      const local = relative(root, resolve(root, cmd));
      if (!local.startsWith('../')) paths.add(local);
    }
    if (/^(?:node|python[\d.]*|ruby|sh|bash|tsx)$/.test(basename(cmd)) &&
        args[0] && !args[0].startsWith('-')) {
      paths.add(relative(root, resolve(root, args[0])));
    }
  }
  return [...paths].sort();
}

async function executable(cmd: string, cwd: string) {
  const paths = cmd.includes('/') ? [cwd] : (process.env.PATH ?? '').split(delimiter);
  for (const path of paths) {
    const candidate = resolve(cwd, path, cmd);
    if (!await access(candidate, constants.X_OK).then(() => true, () => false)) continue;
    const info = await stat(candidate, { bigint: true });
    if (info.isFile()) {
      return [await realpath(candidate), info.dev, info.ino, info.size, info.ctimeNs].map(String);
    }
  }
  fail('VERIFICATION_UNAVAILABLE');
}

export async function freeze(executor: Executor) {
  const { workspace, guard } = executor;
  const rules = required(executor);
  const names = allChecks(workspace.gatekeeper);
  const cwd = await guard.read('.');
  const tree = await stat(cwd, { bigint: true });
  const commands = await Promise.all(rules.map(async (rule, index) => {
    if (rule.cmd === worktreeCommand) {
      if (!usesWorktreeCheck(workspace)) fail('VERIFICATION_UNAVAILABLE');
      return [rule.cmd, 'integrity-v1'];
    }
    if (rule.cmd !== 'gemux:assert') {
      const backend = executor.scriptRunner(names[index]);
      if (!backend) return executable(rule.cmd, cwd);
      const program = await runnerProgram(guard, rule.cmd);
      return [backend, program.cached, ...await executable(program.path, cwd)];
    }
    if (!executor.hostCheck) fail('VERIFICATION_UNAVAILABLE');
    return [rule.cmd, executor.hostCheck.identity];
  }));
  const files = [];
  // Package runners use the local manifest as executable configuration.
  if (rules.some(rule => /^(?:npm|pnpm|yarn)$/.test(basename(rule.cmd)))) {
    const path = await guard.read('package.json', { followSymlinks: false });
    const { scripts, type, packageManager } = JSON.parse(await readFile(path, 'utf8'));
    files.push(['package.json', sha256(JSON.stringify([scripts, type, packageManager]))]);
  }
  for (const entry of entries(executor)) {
    if (/^@\d+\//.test(entry)) fail('VERIFICATION_UNAVAILABLE');
    const file = await guard.read(entry, { followSymlinks: false });
    files.push([entry, sha256(await readFile(file))]);
  }
  return sha256(JSON.stringify([
    cwd, String(tree.dev), String(tree.ino), workspace.gatekeeper, rules, commands, files,
  ]));
}

const generated = new Set(['node_modules', 'coverage', 'dist', 'target', '.cache', '.venv', '__pycache__']);

export async function version(executor: Executor, frozen?: string, globs?: string[], changes?: ReadChanges) {
  const { guard, workspace } = executor;
  const inputs = allChecks(workspace.gatekeeper).map(name => workspace.presets[name]?.inputs);
  const patterns = globs ?? inputs.flatMap(group => group ?? []);
  const match = picomatch(patterns, { dot: true, nonegate: true, noext: true });
  const useDefaults = !globs && (!inputs.length || inputs.some(group => !group?.length));
  const digest = createHash('sha256').update(frozen ?? '');
  if (usesWorktreeCheck(workspace)) {
    if (!changes) fail('VERIFICATION_UNAVAILABLE');
    for (const { path, before, after } of await changes()) {
      digest.update(JSON.stringify([path, before === null ? null : sha256(before), sha256(after)]));
    }
    if (!globs && !workspace.gatekeeper.upstream_presets?.length) {
      if (frozen !== undefined && await freeze(executor) !== frozen) fail('VERIFICATION_CHANGED');
      return digest.digest('hex');
    }
  }
  async function walk(directory: string, prefix: string) {
    const children = await readdir(directory, { withFileTypes: true });
    for (const item of children.sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = prefix + item.name;
      if (item.isSymbolicLink() || /^@\d+(?:\/|$)/.test(path)) continue;
      if (item.isDirectory() && generated.has(item.name)) continue;
      if (!item.isDirectory() && !(item.isFile() && (match(path) ||
          (useDefaults && !/\.(?:md|log|tsbuildinfo)$/i.test(path))))) continue;
      const absolute = await guard.read(path, { followSymlinks: false }).catch(error => {
        if (error.code !== 'FORBIDDEN_PATH') throw error;
      });
      if (!absolute) continue;
      if (item.isDirectory()) {
        await walk(absolute, path + '/');
      } else if (frozen && !match(path) && path === 'package.json') {
        const raw = await readFile(absolute);
        let input = sha256(raw);
        try {
          const manifest = JSON.parse(raw.toString());
          delete manifest.description;
          input = sha256(JSON.stringify(manifest));
        } catch { /* Malformed manifests still count as input changes. */ }
        digest.update(JSON.stringify([path, input]));
      } else {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(absolute)) hash.update(chunk);
        digest.update(JSON.stringify([path, hash.digest('hex')]));
      }
    }
  }
  await walk(await guard.read('.'), '');
  if (frozen !== undefined && await freeze(executor) !== frozen) fail('VERIFICATION_CHANGED');
  return digest.digest('hex');
}
