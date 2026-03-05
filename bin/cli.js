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
const PICK_BRANCH    = process.argv.slice(2).includes('-beta');

function tarballUrl(branch) {
  return `https://github.com/${REPO}/archive/refs/heads/${branch}.tar.gz`;
}
function extractedDir(branch) {
  return `design-playground-${branch}`;
}

// Files/dirs from the repo root to skip when copying into app/playground/
const SKIP = new Set(['.git', '.claude']);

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
  if (fs.existsSync(targetDir)) {
    log.warn(`${targetDir} already exists — it will be replaced.`);
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  // ── 2. Create a temp working directory ───────────────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-playground-'));
  const tarPath = path.join(tmpDir, 'playground.tar.gz');

  try {
    // ── 3. Download the tarball ─────────────────────────────────────────────
    log.info(`Downloading ${c.cyan}${branch}${c.reset} from GitHub...`);
    await download(tarballUrl(branch), tarPath);
    log.ok('Downloaded');

    // ── 4. Extract ──────────────────────────────────────────────────────────
    log.info('Extracting...');
    execSync(`tar -xzf "${tarPath}" -C "${tmpDir}"`, { stdio: 'pipe' });
    log.ok('Extracted');

    // ── 5. Copy files into app/playground/ ─────────────────────────────────
    log.info('Copying files to app/playground/...');
    fs.mkdirSync(targetDir, { recursive: true });

    const srcDir = path.join(tmpDir, extractedDir(branch));
    for (const item of fs.readdirSync(srcDir)) {
      if (SKIP.has(item)) continue;
      fs.cpSync(path.join(srcDir, item), path.join(targetDir, item), { recursive: true });
    }
    log.ok('Files copied');

    // ── 6. Run setup.mjs to install dependencies ────────────────────────────
    console.log();
    log.info('Installing dependencies...\n');
    const result = spawnSync('node', [path.join(targetDir, 'setup.mjs')], {
      cwd: projectRoot,
      stdio: 'inherit',
    });

    if (result.status !== 0) {
      console.log();
      log.warn(
        'Setup did not complete cleanly.\n' +
        '     Run it manually: node app/playground/setup.mjs'
      );
    }
  } catch (err) {
    throw err;
  } finally {
    // ── Cleanup ──────────────────────────────────────────────────────────────
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log();
  console.log(`  ${c.green}${c.bold}✓ Design Playground installed!${c.reset}`);
  log.dim('Start your dev server and visit /playground');
  console.log();
  process.exit(0);
}

main().catch((err) => {
  log.error(err.message);
  process.exit(1);
});
