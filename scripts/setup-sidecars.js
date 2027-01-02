const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { execFileSync } = require('child_process');

const binDir = path.resolve(__dirname, '../src-tauri/bin');
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

// Explicit pinned versions (avoid /releases/latest/ floating URLs).
const SIDECAR_VERSIONS = {
  ytdlp: '2026.11.23',
  ffmpeg: 'b4.4',
  aria2: '1.36.0_2021.08.22',
};

// Sidecar SHA-256 digests:
// - yt-dlp (2026.11.23): verified against official SHA2-256SUMS and GitHub release asset digests.
// - ffmpeg-static (b4.4) and Aria2-Pro-Core (1.36.0_2021.08.22): pinned TOFU digests computed
//   over HTTPS from the exact tagged release assets (neither release publishes checksum files
//   or GitHub asset digests).
// Downloads fail closed unless a valid digest matches OR --allow-unverified is passed.
// Users may also supply overrides via env vars named PDM_SHA256_<UPPER_SNAKE_NAME>.
const SIDECAR_SHA256 = {
  'pdm-yt-dlp-x86_64-unknown-linux-gnu': '249ddb058234276bc449b9cd9492aad9f133bda5923c61a9e39983ae114ef17d',
  'pdm-yt-dlp-aarch64-unknown-linux-gnu': 'fb847a2e4a9ddc8cf5fcfb4bb7f42ba8969ecf72068def0278074f9d300bd13c',
  'pdm-ffmpeg-x86_64-unknown-linux-gnu': 'f406a5eb9cd03ed776fb215096dc52a1a401798b75ab72627ae82f367c9e714e',
  'pdm-ffmpeg-aarch64-unknown-linux-gnu': '1d339661c6c5b8a4a728f731a66203211832fd7f49bcd4768ea2dd54ad4499f6',
  'pdm-aria2c-x86_64-unknown-linux-gnu': 'be6219d91863c4ba1665af5a7cef0485e99faf0ee4c0168beab9e8c0bf894968',
  'pdm-aria2c-aarch64-unknown-linux-gnu': 'bf33c10b378fddbcf12b01c876449a172ea4368213476ae5b424473402bf9dab',
};

// Map of sidecar binaries for Linux (EndeavourOS / Arch Linux focus)
const sidecarTargets = [
  // yt-dlp (pinned version)
  {
    url: `https://github.com/yt-dlp/yt-dlp/releases/download/${SIDECAR_VERSIONS.ytdlp}/yt-dlp_linux`,
    name: 'pdm-yt-dlp-x86_64-unknown-linux-gnu',
    systemBin: 'yt-dlp',
  },
  {
    url: `https://github.com/yt-dlp/yt-dlp/releases/download/${SIDECAR_VERSIONS.ytdlp}/yt-dlp_linux_aarch64`,
    name: 'pdm-yt-dlp-aarch64-unknown-linux-gnu',
    systemBin: 'yt-dlp',
  },

  // ffmpeg (EOL 4.4 static build — prefer system ffmpeg via PDM_PREFER_SYSTEM_SIDECARS=1)
  {
    url: `https://github.com/eugeneware/ffmpeg-static/releases/download/${SIDECAR_VERSIONS.ffmpeg}/linux-x64`,
    name: 'pdm-ffmpeg-x86_64-unknown-linux-gnu',
    systemBin: 'ffmpeg',
    deprecatedWarning:
      'FFmpeg 4.4 static binary is EOL (2021). Set PDM_PREFER_SYSTEM_SIDECARS=1 to use your system ffmpeg package instead.',
  },
  {
    url: `https://github.com/eugeneware/ffmpeg-static/releases/download/${SIDECAR_VERSIONS.ffmpeg}/linux-arm64`,
    name: 'pdm-ffmpeg-aarch64-unknown-linux-gnu',
    systemBin: 'ffmpeg',
    deprecatedWarning:
      'FFmpeg 4.4 static binary is EOL (2021). Set PDM_PREFER_SYSTEM_SIDECARS=1 to use your system ffmpeg package instead.',
  },

  // aria2c (2021 static build — prefer system aria2 via PDM_PREFER_SYSTEM_SIDECARS=1)
  {
    url: `https://github.com/P3TERX/Aria2-Pro-Core/releases/download/${SIDECAR_VERSIONS.aria2}/aria2-1.36.0-static-linux-amd64.tar.gz`,
    name: 'pdm-aria2c-x86_64-unknown-linux-gnu',
    archive: true,
    extractPath: 'aria2c',
    systemBin: 'aria2c',
    deprecatedWarning:
      'Aria2-Pro-Core 1.36.0 (2021-08-22) static binary is outdated. Set PDM_PREFER_SYSTEM_SIDECARS=1 to use your system aria2 package instead.',
  },
  {
    url: `https://github.com/P3TERX/Aria2-Pro-Core/releases/download/${SIDECAR_VERSIONS.aria2}/aria2-1.36.0-static-linux-arm64.tar.gz`,
    name: 'pdm-aria2c-aarch64-unknown-linux-gnu',
    archive: true,
    extractPath: 'aria2c',
    systemBin: 'aria2c',
    deprecatedWarning:
      'Aria2-Pro-Core 1.36.0 (2021-08-22) static binary is outdated. Set PDM_PREFER_SYSTEM_SIDECARS=1 to use your system aria2 package instead.',
  },
];

function resolveTargetTriple(platform, arch) {
  if (platform !== 'linux') {
    throw new Error(`Unsupported platform "${platform}". PDM sidecar setup supports Linux only.`);
  }
  if (arch === 'x64') return 'x86_64-unknown-linux-gnu';
  if (arch === 'arm64') return 'aarch64-unknown-linux-gnu';
  throw new Error(
    `Unsupported Linux architecture "${arch}". Supported architectures are x64 and arm64.`
  );
}

function getExpectedSha256(targetName) {
  const envKey = `PDM_SHA256_${targetName.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`;
  if (process.env[envKey]) {
    return process.env[envKey].trim();
  }
  return SIDECAR_SHA256[targetName] || null;
}

function computeSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex');
}

function verifySha256(filePath, expectedSha256) {
  if (typeof expectedSha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(expectedSha256.trim())) {
    throw new Error(`Invalid expected SHA-256 digest for ${path.basename(filePath)}`);
  }
  const expected = expectedSha256.trim().toLowerCase();
  const actual = computeSha256(filePath).toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${path.basename(filePath)}: expected ${expected}, got ${actual}`
    );
  }
  return { ok: true, actual };
}

/**
 * @param {string} listOutput
 * @param {string | null} [requiredPath]
 * @returns {string[]}
 */
function validateTarEntries(listOutput, requiredPath = null) {
  const lines = String(listOutput || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error('Archive is empty or tar listing produced no entries.');
  }

  let foundRequired = requiredPath === null;
  const parsedEntries = [];

  for (const line of lines) {
    // Support both verbose (`tar -tzvf`) and plain (`tar -tzf`) listings.
    const verboseMatch = line.match(
      /^([dlhbcps-][rwxstST-]{9})\s+\S+(?:\s+\S+)?\s+\d+(?:,\s*\d+)?\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/
    );
    let modeChar = null;
    let entryName = line;

    if (verboseMatch) {
      modeChar = verboseMatch[1][0];
      entryName = verboseMatch[2];
    }

    if (modeChar === 'l' || modeChar === 'h') {
      throw new Error(`Refusing archive containing link entry: "${entryName}"`);
    }
    if (modeChar === 'b' || modeChar === 'c' || modeChar === 'p' || modeChar === 's') {
      throw new Error(`Refusing archive containing special device/pipe entry: "${entryName}"`);
    }

    // Strip link target arrow if present even on malformed lines
    if (entryName.includes(' -> ') || entryName.includes(' link to ')) {
      throw new Error(`Refusing archive containing link entry: "${entryName}"`);
    }

    if (entryName.includes('\0')) {
      throw new Error('Refusing archive entry containing NUL byte.');
    }
    if (entryName.startsWith('/') || entryName.startsWith('\\') || /^[A-Za-z]:/.test(entryName)) {
      throw new Error(`Refusing archive containing absolute path: "${entryName}"`);
    }

    const normalizedSegments = entryName.replace(/\\/g, '/').split('/');
    if (normalizedSegments.includes('..')) {
      throw new Error(`Refusing archive containing path traversal (".."): "${entryName}"`);
    }

    parsedEntries.push(entryName);

    if (requiredPath !== null) {
      const normalizedEntry = entryName.replace(/^\.\//, '');
      const normalizedReq = requiredPath.replace(/^\.\//, '');
      if (normalizedEntry === normalizedReq) {
        if (modeChar !== null && modeChar !== '-') {
          throw new Error(`Required archive entry "${requiredPath}" is not a regular file.`);
        }
        foundRequired = true;
      }
    }
  }

  if (!foundRequired) {
    throw new Error(`Required entry "${requiredPath}" not found in archive.`);
  }

  return parsedEntries;
}

function isSystemBinaryAvailable(binaryName) {
  if (!binaryName) return false;
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return true;
    } catch {
      // Not executable in this PATH directory; keep checking.
    }
  }
  return false;
}

function parseCliArgs(argv) {
  let forceUpdate = false;
  let allowUnverified = false;
  let filterPattern = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-unverified') {
      allowUnverified = true;
    } else if (arg === '--update' || arg === '--force') {
      forceUpdate = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        filterPattern = next.trim().toLowerCase();
        i++;
      }
    } else if (arg.startsWith('--update=') || arg.startsWith('--force=')) {
      forceUpdate = true;
      filterPattern = arg.split('=').slice(1).join('=').trim().toLowerCase();
    } else if (!arg.startsWith('-') && !filterPattern) {
      filterPattern = arg.trim().toLowerCase();
    }
  }

  return { forceUpdate, allowUnverified, filterPattern };
}

function downloadFile(
  url,
  destPath,
  {
    force = false,
    timeoutMs = REQUEST_TIMEOUT_MS,
    expectedSha256 = null,
    allowUnverified = false,
    skipVerify = false,
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (!force && fs.existsSync(destPath)) {
      console.log(`[SKIP] ${path.basename(destPath)} already exists.`);
      return resolve();
    }

    if (!skipVerify && !expectedSha256 && !allowUnverified) {
      return reject(
        new Error(
          `No verified SHA-256 digest configured for ${path.basename(destPath)}. ` +
            `Populate SIDECAR_SHA256 / env override, or pass --allow-unverified for local development.`
        )
      );
    }

    const tmpPath = `${destPath}.tmp.${process.pid}`;
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }

    const cleanupTmp = () => {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure when already rejecting.
      }
    };

    console.log(`[DOWNLOADING] ${url} -> ${path.basename(destPath)}`);

    const requestUrl = (targetUrl, redirectsLeft) => {
      let parsedUrl;
      try {
        parsedUrl = new URL(targetUrl);
      } catch (err) {
        cleanupTmp();
        return reject(new Error(`Invalid download URL "${targetUrl}": ${err.message}`));
      }
      if (parsedUrl.protocol !== 'https:') {
        cleanupTmp();
        return reject(new Error(`Refusing non-HTTPS download URL: ${targetUrl}`));
      }

      const req = https.get(parsedUrl, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            cleanupTmp();
            return reject(new Error(`Too many redirects while downloading ${url}`));
          }
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          return requestUrl(nextUrl, redirectsLeft - 1);
        }

        if (res.statusCode !== 200) {
          res.resume();
          cleanupTmp();
          return reject(new Error(`Unexpected HTTP status code ${res.statusCode} for ${targetUrl}`));
        }

        const file = fs.createWriteStream(tmpPath);
        let settled = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          file.destroy();
          cleanupTmp();
          reject(err);
        };

        file.on('error', fail);
        res.on('error', fail);
        res.pipe(file);

        file.on('finish', () => {
          file.close((closeErr) => {
            if (settled) return;
            if (closeErr) {
              return fail(closeErr);
            }
            try {
              if (!skipVerify) {
                if (expectedSha256) {
                  verifySha256(tmpPath, expectedSha256);
                  console.log(`[VERIFIED] SHA-256 OK for ${path.basename(destPath)}`);
                } else {
                  console.warn(
                    `[WARN] Proceeding without SHA-256 verification for ${path.basename(destPath)} (--allow-unverified).`
                  );
                }
              }
              fs.chmodSync(tmpPath, 0o755);
              fs.renameSync(tmpPath, destPath);
              settled = true;
              resolve();
            } catch (verifyOrRenameErr) {
              fail(verifyOrRenameErr);
            }
          });
        });
      });

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Download timed out after ${timeoutMs}ms: ${targetUrl}`));
      });

      req.on('error', (err) => {
        cleanupTmp();
        reject(err);
      });
    };

    requestUrl(url, MAX_REDIRECTS);
  });
}

/**
 * @param {{ url: string, name: string, archive?: boolean, extractPath?: string, deprecatedWarning?: string }} target
 * @param {{ force?: boolean, allowUnverified?: boolean, expectedSha256?: string | null, destDir?: string }} [options]
 * @returns {Promise<void>}
 */
function processTarget(
  target,
  { force = false, allowUnverified = false, expectedSha256 = undefined, destDir = binDir } = {}
) {
  const destPath = path.join(destDir, target.name);
  if (!force && fs.existsSync(destPath)) {
    console.log(`[SKIP] ${target.name} already exists.`);
    return Promise.resolve();
  }

  if (target.deprecatedWarning) {
    console.warn(`[WARN] ${target.deprecatedWarning}`);
  }

  const resolvedHash = expectedSha256 === undefined ? getExpectedSha256(target.name) : expectedSha256;

  if (!target.archive) {
    return downloadFile(target.url, destPath, {
      force,
      expectedSha256: resolvedHash,
      allowUnverified,
    }).then(() => {
      console.log(`[DONE] ${target.name}`);
    });
  }

  if (!target.url.endsWith('.tar.gz')) {
    return Promise.reject(
      new Error(`Unsupported archive format for ${target.name}: ${target.url}`)
    );
  }

  if (!resolvedHash && !allowUnverified) {
    return Promise.reject(
      new Error(
        `No verified SHA-256 digest configured for ${target.name}. ` +
          `Populate SIDECAR_SHA256 / env override, or pass --allow-unverified for local development.`
      )
    );
  }

  const tempArchive = path.join(destDir, `temp_${target.name}.tar.gz`);
  return downloadFile(target.url, tempArchive, {
    force: true,
    expectedSha256: resolvedHash,
    allowUnverified,
  }).then(() => {
    console.log(`[EXTRACTING] ${target.name}`);
    const extractedFile = path.join(destDir, target.extractPath);
    try {
      const listing = execFileSync('tar', ['-tzvf', path.basename(tempArchive)], {
        cwd: destDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      validateTarEntries(listing, target.extractPath);

      execFileSync('tar', ['-xzf', path.basename(tempArchive), '--', target.extractPath], {
        cwd: destDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stat = fs.lstatSync(extractedFile);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Extracted entry "${target.extractPath}" is not a regular file.`);
      }

      fs.renameSync(extractedFile, destPath);
      fs.chmodSync(destPath, 0o755);

      const parentDir = path.dirname(extractedFile);
      if (parentDir !== destDir && fs.existsSync(parentDir)) {
        fs.rmSync(parentDir, { recursive: true, force: true });
      }

      console.log(`[DONE] ${target.name}`);
    } catch (e) {
      if (fs.existsSync(extractedFile)) {
        try {
          fs.rmSync(extractedFile, { force: true });
        } catch {
          // Ignore cleanup error
        }
      }
      throw e;
    } finally {
      if (fs.existsSync(tempArchive)) {
        fs.unlinkSync(tempArchive);
      }
    }
  });
}

const PORTABLE_LINK_FALLBACK_CODES = new Set([
  'EXDEV',
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EMLINK',
  'EOPNOTSUPP',
]);

function unlinkIfPresent(filePath, fsOps = fs) {
  try {
    fsOps.unlinkSync(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

function mirrorSidecar(srcPath, destPath, fsOps = fs) {
  const tmpDestPath = `${destPath}.tmp.${process.pid}`;
  unlinkIfPresent(tmpDestPath, fsOps);
  let mode = 'copy';

  try {
    try {
      fsOps.linkSync(srcPath, tmpDestPath);
      mode = 'hardlink';
      fsOps.chmodSync(tmpDestPath, 0o755);
    } catch (linkErr) {
      unlinkIfPresent(tmpDestPath, fsOps);
      if (!linkErr || !PORTABLE_LINK_FALLBACK_CODES.has(linkErr.code)) {
        throw linkErr;
      }
      try {
        fsOps.symlinkSync(path.resolve(srcPath), tmpDestPath);
        mode = 'symlink';
      } catch (symlinkErr) {
        unlinkIfPresent(tmpDestPath, fsOps);
        if (!symlinkErr || !PORTABLE_LINK_FALLBACK_CODES.has(symlinkErr.code)) {
          throw symlinkErr;
        }
        fsOps.copyFileSync(srcPath, tmpDestPath);
        fsOps.chmodSync(tmpDestPath, 0o755);
        mode = 'copy';
      }
    }

    fsOps.renameSync(tmpDestPath, destPath);
    return mode;
  } catch (err) {
    unlinkIfPresent(tmpDestPath, fsOps);
    throw err;
  }
}

async function main() {
  const { forceUpdate, allowUnverified, filterPattern } = parseCliArgs(process.argv.slice(2));
  const preferSystem =
    process.env.PDM_PREFER_SYSTEM_SIDECARS === '1' ||
    String(process.env.PDM_PREFER_SYSTEM_SIDECARS || '').toLowerCase() === 'true';

  console.log(
    `Setting up Tauri sidecars for Linux...${forceUpdate ? ' (update mode)' : ''}${
      preferSystem ? ' (prefer system sidecars)' : ''
    }`
  );

  if (process.platform !== 'linux') {
    console.log(
      '[INFO] PDM is currently focused solely on Linux (EndeavourOS / Arch Linux). Skipping non-Linux platforms.'
    );
    return;
  }

  const targetTriple = resolveTargetTriple(process.platform, process.arch);
  if (!fs.existsSync(binDir)) {
    fs.mkdirSync(binDir, { recursive: true });
  }

  const failures = [];

  for (const target of sidecarTargets) {
    if (!target.name.includes(targetTriple)) {
      continue;
    }
    if (
      filterPattern &&
      !target.name.toLowerCase().includes(filterPattern) &&
      !target.url.toLowerCase().includes(filterPattern)
    ) {
      continue;
    }
    if (preferSystem && isSystemBinaryAvailable(target.systemBin)) {
      console.log(`[SYSTEM] Using system ${target.systemBin} from PATH for ${target.name}.`);
      continue;
    }
    try {
      await processTarget(target, { force: forceUpdate, allowUnverified });
    } catch (e) {
      console.error(`[ERROR] Failed to setup ${target.name}: ${e.message}`);
      failures.push({ name: target.name, error: e.message });
    }
  }

  // Also mirror to src-tauri/target/debug if directory exists (for immediate tauri dev execution)
  const targetDebugDir = path.resolve(__dirname, '../src-tauri/target/debug');
  if (fs.existsSync(targetDebugDir)) {
    const mappings = [
      { src: `pdm-aria2c-${targetTriple}`, dest: 'pdm-aria2c' },
      { src: `pdm-ffmpeg-${targetTriple}`, dest: 'pdm-ffmpeg' },
      { src: `pdm-yt-dlp-${targetTriple}`, dest: 'pdm-yt-dlp' },
    ];
    for (const m of mappings) {
      if (
        filterPattern &&
        !m.src.toLowerCase().includes(filterPattern) &&
        !m.dest.toLowerCase().includes(filterPattern)
      ) {
        continue;
      }
      const srcPath = path.join(binDir, m.src);
      const destPath = path.join(targetDebugDir, m.dest);
      if (fs.existsSync(srcPath)) {
        try {
          const mode = mirrorSidecar(srcPath, destPath);
          const verb = mode === 'copy' ? 'copied' : `${mode}ed`;
          console.log(`[MIRROR] ${m.dest} ${verb} to target/debug`);
        } catch (err) {
          if (err.code === 'ETXTBSY') {
            console.log(
              `[INFO] ${m.dest} is currently running in target/debug (skipped active process).`
            );
          } else {
            console.warn(`[WARN] Could not mirror ${m.dest}: ${err.message}`);
          }
        }
      }
    }
  }

  if (failures.length > 0) {
    console.error(`Setup failed for ${failures.length} sidecar(s).`);
    process.exitCode = 1;
    return;
  }

  console.log('Setup complete!');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[FATAL] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  REQUEST_TIMEOUT_MS,
  SIDECAR_SHA256,
  SIDECAR_VERSIONS,
  computeSha256,
  downloadFile,
  isSystemBinaryAvailable,
  mirrorSidecar,
  parseCliArgs,
  processTarget,
  resolveTargetTriple,
  sidecarTargets,
  validateTarEntries,
  verifySha256,
};
