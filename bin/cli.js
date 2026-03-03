#!/usr/bin/env node

'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

// ─── Constants ────────────────────────────────────────────────────────────────

const TARBALL_URL =
  'https://github.com/B1u3B01t/design-playground/archive/refs/heads/master.tar.gz';
const EXTRACTED_DIR = 'design-playground-master';

// Files/dirs from the repo root to skip when copying into app/playground/
const SKIP = new Set(['.git', '.gitignore', 'docs', 'examples', '.claude', 'SETUP.md']);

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

  // ── 0. Check for an existing installation ────────────────────────────────
  if (fs.existsSync(targetDir)) {
    log.warn(`${targetDir} already exists — it will be replaced.`);
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  // ── 1. Create a temp working directory ───────────────────────────────────
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-playground-'));
  const tarPath = path.join(tmpDir, 'playground.tar.gz');

  try {
    // ── 2. Download the tarball ─────────────────────────────────────────────
    log.info('Downloading latest playground from GitHub...');
    await download(TARBALL_URL, tarPath);
    log.ok('Downloaded');

    // ── 3. Extract ──────────────────────────────────────────────────────────
    log.info('Extracting...');
    execSync(`tar -xzf "${tarPath}" -C "${tmpDir}"`, { stdio: 'pipe' });
    log.ok('Extracted');

    // ── 4. Copy files into app/playground/ ─────────────────────────────────
    log.info('Copying files to app/playground/...');
    fs.mkdirSync(targetDir, { recursive: true });

    const srcDir = path.join(tmpDir, EXTRACTED_DIR);
    for (const item of fs.readdirSync(srcDir)) {
      if (SKIP.has(item)) continue;
      fs.cpSync(path.join(srcDir, item), path.join(targetDir, item), { recursive: true });
    }
    log.ok('Files copied');

    // ── 5. Run setup.mjs to install dependencies ────────────────────────────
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
}

main().catch((err) => {
  log.error(err.message);
  process.exit(1);
});
