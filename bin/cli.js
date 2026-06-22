#!/usr/bin/env node

'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

// ─── Constants ────────────────────────────────────────────────────────────────

const REPO           = 'B1u3B01t/design-playground';
const DEFAULT_BRANCH = 'master';
const VERSION_FILE   = '.design-playground-version';
const CLI_ARGS       = process.argv.slice(2);
const PICK_BRANCH    = CLI_ARGS.includes('-beta');
const UPDATE_MODE    = CLI_ARGS.includes('--update');

function tarballUrl(branch) {
  return `https://github.com/${REPO}/archive/refs/heads/${branch}.tar.gz`;
}
function extractedDir(branch) {
  return `design-playground-${branch}`;
}

// Files/dirs from the repo root to skip when copying into app/playground/
const SKIP = new Set(['.git', '.claude']);

// Files and dirs inside app/playground/ that should be preserved on upgrade
const PRESERVE_FILES = [
  'registry.tsx',
  'discovery.json',
  path.join('iterations', 'index.ts'),
  path.join('iterations', 'tree.json'),
];

const PRESERVE_GLOBS = {
  iterations: (f) => f.includes('.iteration-') && f.endsWith('.tsx'),
  data: (f) => f.endsWith('.mockData.ts'),
};

const PRESERVE_DIRS = [path.join('iterations', 'iterations-images')];

// ─── Colors ───────────────────────────────────────────────────────────────────

const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
};

const log = {
  info: (msg) => console.log(`  ${c.cyan}◆${c.reset} ${msg}`),
  ok: (msg) => console.log(`  ${c.green}✓${c.reset} ${msg}`),
  warn: (msg) => console.log(`  ${c.yellow}⚠${c.reset}  ${msg}`),
  error: (msg) => console.error(`  ${c.red}✗${c.reset}  ${msg}`),
  dim: (msg) => console.log(`  ${c.dim}${msg}${c.reset}`),
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Walk up from startDir until we find a package.json, returning that directory.
 */
function findProjectRoot(startDir) {
  let dir = startDir;
  while (true) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return startDir; // reached filesystem root
    dir = parent;
  }
}

/**
 * Find the Next.js app/ directory. Checks src/app then app, falls back to app/.
 */
function findAppDir(root) {
  for (const rel of ['src/app', 'app']) {
    const candidate = path.join(root, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(root, 'app');
}

/**
 * Download a URL (following redirects) to a local file path.
 */
function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);

    function get(url) {
      https
        .get(url, { headers: { 'User-Agent': 'design-playground-cli' } }, (res) => {
          if (res.statusCode === 301 || res.statusCode === 302) {
            file.close();
            fs.unlinkSync(dest);
            // Re-open the write stream for the redirect
            const newFile = fs.createWriteStream(dest);
            return https
              .get(
                res.headers.location,
                { headers: { 'User-Agent': 'design-playground-cli' } },
                (res2) => {
                  res2.pipe(newFile);
                  newFile.on('finish', () => newFile.close(resolve));
                }
              )
              .on('error', reject);
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode} — could not download tarball`));
          }
          res.pipe(file);
          file.on('finish', () => file.close(resolve));
        })
        .on('error', reject);
    }

    get(url);
  });
}

/**
 * Fetch the HEAD commit SHA for a branch via the GitHub API.
 */
function fetchBranchHeadSha(branch) {
  return new Promise((resolve, reject) => {
    const url = `https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(branch)}`;
    https
      .get(url, { headers: { 'User-Agent': 'design-playground-cli' } }, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode} — could not fetch branch HEAD`));
          }
          try {
            const parsed = JSON.parse(data);
            if (!parsed.sha) return reject(new Error('Invalid GitHub response — missing sha'));
            resolve(parsed.sha);
          } catch {
            reject(new Error('Invalid GitHub response — could not parse branch HEAD'));
          }
        });
      })
      .on('error', reject);
  });
}

/**
 * Write the installed version sidecar (branch + commit SHA).
 */
function writeVersionSidecar(targetDir, branch, sha) {
  const payload = JSON.stringify({ branch, sha }, null, 2) + '\n';
  fs.writeFileSync(path.join(targetDir, VERSION_FILE), payload, 'utf8');
}

/**
 * Copy extracted playground source into a destination directory.
 */
function copyPlaygroundSource(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of fs.readdirSync(srcDir)) {
    if (SKIP.has(item)) continue;
    fs.cpSync(path.join(srcDir, item), path.join(destDir, item), { recursive: true });
  }
}

/**
 * Replace targetDir with stagedDir (target is removed only once staging is ready).
 */
function swapTargetDir(stagedDir, targetDir) {
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  fs.cpSync(stagedDir, targetDir, { recursive: true });
}

/**
 * Fetch available branches from the GitHub API.
 * Falls back to ['master'] on any error (rate-limit, network, etc.).
 */
function fetchBranches() {
  return new Promise((resolve) => {
    const url = `https://api.github.com/repos/${REPO}/branches`;
    https
      .get(url, { headers: { 'User-Agent': 'design-playground-cli' } }, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const names = JSON.parse(data).map((b) => b.name);
            // Always put master first
            const sorted = [
              ...names.filter((n) => n === DEFAULT_BRANCH),
              ...names.filter((n) => n !== DEFAULT_BRANCH),
            ];
            resolve(sorted.length ? sorted : [DEFAULT_BRANCH]);
          } catch {
            resolve([DEFAULT_BRANCH]);
          }
        });
      })
      .on('error', () => resolve([DEFAULT_BRANCH]));
  });
}

/**
 * Arrow-key branch selector using raw stdin.
 * ↑ ↓ to move, Enter to confirm, Ctrl+C to abort.
 * Falls back silently to master if stdin is not a TTY.
 */
function selectBranchArrow(branches) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) return resolve(DEFAULT_BRANCH);

    let selected = 0;

    function renderList(isFirst) {
      if (!isFirst) {
        process.stdout.write(`\x1b[${branches.length}A`); // move cursor up N lines
      }
      branches.forEach((branch, i) => {
        const active  = i === selected;
        const pointer = active ? `${c.cyan}❯${c.reset}` : ' ';
        const name    = active ? `${c.cyan}${c.bold}${branch}${c.reset}` : branch;
        const tag     = branch === DEFAULT_BRANCH ? `  ${c.dim}(recommended)${c.reset}` : '';
        process.stdout.write(`\r\x1b[K  ${pointer} ${name}${tag}\n`);
      });
    }

    // Header + blank line, then the initial list
    process.stdout.write(
      `  ${c.bold}? Select a branch${c.reset}  ${c.dim}↑ ↓ navigate  enter to confirm${c.reset}\n\n`
    );
    renderList(true);

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', function handler(key) {
      if (key === '\r' || key === '\n') {
        // Enter — confirm
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        resolve(branches[selected]);
      } else if (key === '\x1b[A' && selected > 0) {
        // Up arrow
        selected--;
        renderList(false);
      } else if (key === '\x1b[B' && selected < branches.length - 1) {
        // Down arrow
        selected++;
        renderList(false);
      } else if (key === '\x03') {
        // Ctrl+C
        process.stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(0);
      }
    });
  });
}

/**
 * Generic arrow-key menu selector.
 * options: [{ label, value }]
 * ↑ ↓ to move, Enter to confirm, Ctrl+C to abort.
 * Caller is responsible for checking process.stdin.isTTY before using.
 */
function selectMenuArrow(options) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      return resolve(options[0].value);
    }

    let selected = 0;

    function renderList(isFirst) {
      if (!isFirst) {
        process.stdout.write(`\x1b[${options.length}A`);
      }
      options.forEach((opt, i) => {
        const active  = i === selected;
        const pointer = active ? `${c.cyan}❯${c.reset}` : ' ';
        const label   = active ? `${c.cyan}${c.bold}${opt.label}${c.reset}` : opt.label;
        process.stdout.write(`\r\x1b[K  ${pointer} ${label}\n`);
      });
    }

    process.stdout.write(
      `  ${c.bold}? What would you like to do?${c.reset}  ${c.dim}↑ ↓ navigate  enter to confirm${c.reset}\n\n`
    );
    renderList(true);

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    process.stdin.on('data', function handler(key) {
      if (key === '\r' || key === '\n') {
        process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.removeListener('data', handler);
        process.stdout.write('\n');
        resolve(options[selected].value);
      } else if (key === '\x1b[A' && selected > 0) {
        selected--;
        renderList(false);
      } else if (key === '\x1b[B' && selected < options.length - 1) {
        selected++;
        renderList(false);
      } else if (key === '\x03') {
        process.stdin.setRawMode(false);
        process.stdout.write('\n');
        process.exit(0);
      }
    });
  });
}

/**
 * Backup user-generated files from targetDir into a temporary directory.
 * Returns the backup directory path (or null if nothing was backed up).
 */
function backupUserFiles(targetDir) {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-playground-backup-'));
  const backedUp = [];

  // Individual files
  for (const rel of PRESERVE_FILES) {
    const src = path.join(targetDir, rel);
    if (fs.existsSync(src)) {
      const dest = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(src, dest, { recursive: false });
      backedUp.push(rel);
    }
  }

  // Pattern-based files in specific dirs
  for (const [dirName, predicate] of Object.entries(PRESERVE_GLOBS)) {
    const dirPath = path.join(targetDir, dirName);
    if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
      for (const file of fs.readdirSync(dirPath)) {
        if (!predicate(file)) continue;
        const rel = path.join(dirName, file);
        const src = path.join(targetDir, rel);
        const dest = path.join(backupDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(src, dest, { recursive: false });
        backedUp.push(rel);
      }
    }
  }

  // Whole directories
  for (const relDir of PRESERVE_DIRS) {
    const srcDir = path.join(targetDir, relDir);
    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
      const destDir = path.join(backupDir, relDir);
      fs.mkdirSync(path.dirname(destDir), { recursive: true });
      fs.cpSync(srcDir, destDir, { recursive: true });
      backedUp.push(`${relDir}/`);
    }
  }

  if (backedUp.length === 0) {
    // Nothing to back up; clean up directory and return null
    fs.rmSync(backupDir, { recursive: true, force: true });
    return null;
  }

  log.dim(`Preserving user files (${backedUp.length} items).`);
  return backupDir;
}

/**
 * Restore all files from backupDir back into targetDir.
 */
function restoreUserFiles(targetDir, backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return;

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(backupDir, full);
        const dest = path.join(targetDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.cpSync(full, dest, { recursive: false });
      }
    }
  }

  walk(backupDir);
  log.ok('User files restored');
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log(
    `\n${c.bold}${c.cyan}  Design Playground${c.reset}  ${c.dim}— installer${c.reset}\n`
  );

  const cwd = process.cwd();
  const projectRoot = findProjectRoot(cwd);
  const appDir = findAppDir(projectRoot);
  const targetDir = path.join(appDir, 'playground');

  log.dim(`project root  : ${projectRoot}`);
  log.dim(`install target: ${targetDir}`);
  console.log();

  // ── 0. Branch selection (only when -dev flag is passed) ──────────────────
  let branch = DEFAULT_BRANCH;
  if (PICK_BRANCH) {
    log.info('Fetching available branches...');
    const branches = await fetchBranches();
    console.log();
    branch = await selectBranchArrow(branches);
  }
  log.dim(`branch: ${branch}`);
  console.log();

  // ── 1. Check for an existing installation ────────────────────────────────
  let backupDir = null;
  if (fs.existsSync(targetDir)) {
    if (UPDATE_MODE) {
      log.info('Upgrading playground (preserving your iterations & registry)...');
      backupDir = backupUserFiles(targetDir);
      log.warn(`${targetDir} already exists — it will be replaced once download completes.`);
    } else if (!process.stdin.isTTY) {
      // Non-interactive: keep existing reset behavior (clean install).
      log.warn(`${targetDir} already exists — it will be replaced once download completes.`);
    } else {
      console.log(`  Existing playground detected at ${path.relative(projectRoot, targetDir)}/\n`);
      const choice = await selectMenuArrow([
        {
          label: 'Upgrade  — Update playground code, keep your iterations & registry',
          value: 'upgrade',
        },
        {
          label: 'Reset    — Clean install (removes all your data)',
          value: 'reset',
        },
        {
          label: 'Cancel   — Exit without changes',
          value: 'cancel',
        },
      ]);

      if (choice === 'cancel') {
        log.info('Cancelled — no changes were made.');
        process.exit(0);
      }

      if (choice === 'upgrade') {
        backupDir = backupUserFiles(targetDir);
      }

      log.warn(`${targetDir} already exists — it will be replaced once download completes.`);
    }
  }

  // ── 2. Create a temp working directory ───────────────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-playground-'));
  const tarPath = path.join(tmpDir, 'playground.tar.gz');
  let swapped = false;

  try {
    // ── 3. Resolve branch HEAD before download ──────────────────────────────
    log.info(`Resolving ${c.cyan}${branch}${c.reset} HEAD...`);
    const commitSha = await fetchBranchHeadSha(branch);
    log.dim(`commit: ${commitSha.slice(0, 7)}`);

    // ── 4. Download the tarball ───────────────────────────────────────────
    log.info(`Downloading ${c.cyan}${branch}${c.reset} from GitHub...`);
    await download(tarballUrl(branch), tarPath);
    log.ok('Downloaded');

    // ── 5. Extract ──────────────────────────────────────────────────────────
    log.info('Extracting...');
    execSync(`tar -xzf "${tarPath}" -C "${tmpDir}"`, { stdio: 'pipe' });
    log.ok('Extracted');

    // ── 6. Stage files before touching the live install ─────────────────────
    const stagedDir = path.join(tmpDir, 'staged-playground');
    const srcDir = path.join(tmpDir, extractedDir(branch));

    log.info('Staging playground files...');
    copyPlaygroundSource(srcDir, stagedDir);
    log.ok('Staged');

    if (backupDir) {
      log.info('Restoring your iterations, registry, and data into staging...');
      restoreUserFiles(stagedDir, backupDir);
    }

    // ── 7. Safe swap — only remove live install once staging is ready ───────
    log.info('Installing playground files...');
    swapTargetDir(stagedDir, targetDir);
    swapped = true;
    log.ok('Files installed');

    writeVersionSidecar(targetDir, branch, commitSha);
    log.ok('Version recorded');

    if (backupDir) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      backupDir = null;
    }

    // ── 8. Run setup.mjs to install dependencies ────────────────────────────
    console.log();
    log.info('Installing dependencies...\n');
    const result = spawnSync(process.execPath, [path.join(targetDir, 'setup.mjs')], {
      cwd: projectRoot,
      stdio: 'inherit',
      env: process.env,
    });

    if (result.status !== 0) {
      console.log();
      log.error('Setup did not complete cleanly.');
      log.dim('Run it manually: node app/playground/setup.mjs');
      process.exit(result.status ?? 1);
    }
  } catch (err) {
    if (swapped && backupDir && fs.existsSync(backupDir) && fs.existsSync(targetDir)) {
      restoreUserFiles(targetDir, backupDir);
    }
    throw err;
  } finally {
    if (backupDir && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log();
  const doneMsg = UPDATE_MODE
    ? `${c.green}${c.bold}✓ Design Playground updated!${c.reset}`
    : `${c.green}${c.bold}✓ Design Playground installed!${c.reset}`;
  console.log(`  ${doneMsg}`);
  log.dim('Start your dev server and visit /playground');
  console.log();
  process.exit(0);
}

main().catch((err) => {
  log.error(err.message);
  process.exit(1);
});
