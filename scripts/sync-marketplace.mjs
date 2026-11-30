#!/usr/bin/env node
// Sync marketplace.json plugin versions from each plugin's .claude-plugin/plugin.json.
// Run with --check to fail (exit 1) on drift without writing.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = resolve(repoRoot, 'scripts/plugin-content-hashes.json');

// `.claude-plugin/marketplace.json` is currently a symlink to the one under
// `.github/plugin/`, but list both so this keeps working if they ever become
// independent files. Dedupe by real path so a shared target is processed once
// (otherwise --check reports the same drift twice under two paths).
const MARKETPLACES = [
  ...new Set(
    ['.claude-plugin/marketplace.json', '.github/plugin/marketplace.json'].map((p) => {
      const abs = resolve(repoRoot, p);
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    }),
  ),
];

const checkOnly = process.argv.includes('--check');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const pluginVersion = (source) => {
  const path = resolve(repoRoot, source, '.claude-plugin/plugin.json');
  return readJson(path).version;
};

// Files that describe the plugin rather than ship behaviour; changing them
// does not require a version bump.
const HASH_IGNORED = new Set(['plugin.json', 'README.md', '.claude-plugin', '.github']);

const contentHash = (pluginDir) => {
  const files = [];
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === '' && HASH_IGNORED.has(name)) continue;
      const abs = resolve(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      // statSync follows symlinks, so skills linked from packages/skills are hashed by content.
      if (statSync(abs).isDirectory()) walk(abs, relPath);
      else files.push([relPath, abs]);
    }
  };
  walk(pluginDir, '');
  const hash = createHash('sha256');
  for (const [relPath, abs] of files) {
    hash.update(`${relPath}\0`);
    hash.update(readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'));
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
};

let drifted = false;

for (const marketplacePath of MARKETPLACES) {
  const marketplace = readJson(marketplacePath);
  let touched = false;

  for (const plugin of marketplace.plugins ?? []) {
    const expected = pluginVersion(plugin.source);
    if (plugin.version !== expected) {
      drifted = true;
      touched = true;
      console.log(`${marketplacePath}: ${plugin.name} ${plugin.version} -> ${expected}`);
      plugin.version = expected;
    }
  }

  if (touched && !checkOnly) {
    writeFileSync(marketplacePath, JSON.stringify(marketplace, null, 2) + '\n');
  }
}

// Keep the portable Agent Plugins manifest (agent-plugins.org) in sync too.
const portableSources = new Set(
  MARKETPLACES.flatMap((p) => readJson(p).plugins ?? []).map((plugin) => plugin.source),
);
for (const source of portableSources) {
  const portablePath = resolve(repoRoot, source, 'plugin.json');
  const portable = readJson(portablePath);
  const expected = pluginVersion(source);
  if (portable.version !== expected) {
    drifted = true;
    console.log(`${portablePath}: ${portable.name} ${portable.version} -> ${expected}`);
    if (!checkOnly) {
      portable.version = expected;
      writeFileSync(portablePath, JSON.stringify(portable, null, 2) + '\n');
    }
  }
}

const pluginsBySource = new Map(
  MARKETPLACES.flatMap((p) => readJson(p).plugins ?? []).map((plugin) => [plugin.source, plugin]),
);
const currentPlugins = [...pluginsBySource.values()];
const currentNames = new Set(currentPlugins.map((plugin) => plugin.name));
let lock = {};
try {
  lock = readJson(LOCK_PATH);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const nextLock = {};
let lockOutOfDate = false;
let contentChanged = false;
for (const plugin of currentPlugins) {
  const version = pluginVersion(plugin.source);
  const hash = contentHash(resolve(repoRoot, plugin.source));
  const existing = lock[plugin.name];
  if (existing?.version === version && existing.hash !== hash) {
    contentChanged = true;
    console.error(
      `${plugin.name}: content changed but version is still ${version}. Bump "version" in ${plugin.source}/.claude-plugin/plugin.json (and .github/plugin.json), then run pnpm marketplace:sync.`,
    );
    nextLock[plugin.name] = existing;
  } else {
    if (!existing || existing.version !== version) lockOutOfDate = true;
    nextLock[plugin.name] = { version, hash };
  }
}

if (Object.keys(lock).some((name) => !currentNames.has(name))) lockOutOfDate = true;
if (lockOutOfDate && checkOnly) {
  console.error('Plugin content hash lock out of date — run pnpm marketplace:sync.');
}
if (lockOutOfDate) drifted = true;

let lockUpdated = false;
if (!checkOnly && !contentChanged) {
  const sortedLock = Object.fromEntries(
    Object.entries(nextLock).sort(([a], [b]) => a.localeCompare(b)),
  );
  if (JSON.stringify(sortedLock) !== JSON.stringify(lock)) {
    writeFileSync(LOCK_PATH, JSON.stringify(sortedLock, null, 2) + '\n');
    lockUpdated = true;
  }
}

if (drifted && checkOnly) {
  console.error('\nMarketplace plugin versions are out of sync with plugin.json sources.');
  console.error('Run `pnpm marketplace:sync` to fix.');
}

if (contentChanged) process.exitCode = 1;
if (drifted && checkOnly) process.exitCode = 1;

if (!drifted && !contentChanged && !lockUpdated) {
  console.log('Marketplace versions in sync.');
} else if (!contentChanged) {
  console.log('\nMarketplace versions synced.');
}
