const fs = require('fs');
const https = require('https');
const path = require('path');
const { execSync } = require('child_process');

const binDir = path.resolve(__dirname, '../src-tauri/bin');

if (!fs.existsSync(binDir)) {
  fs.mkdirSync(binDir, { recursive: true });
}

// Map of sidecar binaries for Linux (EndeavourOS / Arch Linux focus)
const sidecarTargets = [
  // yt-dlp
  { url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux', name: 'pdm-yt-dlp-x86_64-unknown-linux-gnu' },
  { url: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64', name: 'pdm-yt-dlp-aarch64-unknown-linux-gnu' },
  
  // ffmpeg
  { url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b4.4/linux-x64', name: 'pdm-ffmpeg-x86_64-unknown-linux-gnu' },
  { url: 'https://github.com/eugeneware/ffmpeg-static/releases/download/b4.4/linux-arm64', name: 'pdm-ffmpeg-aarch64-unknown-linux-gnu' },

  // aria2c
  { 
    url: 'https://github.com/P3TERX/Aria2-Pro-Core/releases/download/1.36.0_2021.08.22/aria2-1.36.0-static-linux-amd64.tar.gz', 
    name: 'pdm-aria2c-x86_64-unknown-linux-gnu',
    archive: true,
    extractPath: 'aria2c'
  },
  { 
    url: 'https://github.com/P3TERX/Aria2-Pro-Core/releases/download/1.36.0_2021.08.22/aria2-1.36.0-static-linux-arm64.tar.gz', 
    name: 'pdm-aria2c-aarch64-unknown-linux-gnu',
    archive: true,
    extractPath: 'aria2c'
  }
];

const MAX_REDIRECTS = 5;

function parseCliArgs(argv) {
  let forceUpdate = false;
  let filterPattern = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update' || arg === '--force') {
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

  return { forceUpdate, filterPattern };
}

function downloadFile(url, destPath, { force = false } = {}) {
  return new Promise((resolve, reject) => {
    if (!force && fs.existsSync(destPath)) {
      console.log(`[SKIP] ${path.basename(destPath)} already exists.`);
      return resolve();
    }

    const tmpPath = `${destPath}.tmp.${process.pid}`;
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }

    console.log(`[DOWNLOADING] ${url} -> ${path.basename(destPath)}`);

    const requestUrl = (targetUrl, redirectsLeft) => {
      https.get(targetUrl, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            return reject(new Error(`Too many redirects while downloading ${url}`));
          }
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          return requestUrl(nextUrl, redirectsLeft - 1);
        }

        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`Status Code: ${res.statusCode}`));
        }

        const file = fs.createWriteStream(tmpPath);
        let settled = false;

        const fail = (err) => {
          if (settled) return;
          settled = true;
          file.destroy();
          fs.unlink(tmpPath, () => {});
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
              if (!destPath.endsWith('.exe')) {
                fs.chmodSync(tmpPath, 0o755);
              }
              fs.renameSync(tmpPath, destPath);
              settled = true;
              resolve();
            } catch (renameErr) {
              fail(renameErr);
            }
          });
        });
      }).on('error', (err) => {
        fs.unlink(tmpPath, () => {});
        reject(err);
      });
    };

    requestUrl(url, MAX_REDIRECTS);
  });
}

function processTarget(target, { force = false } = {}) {
  const destPath = path.join(binDir, target.name);
  if (!force && fs.existsSync(destPath)) {
    console.log(`[SKIP] ${target.name} already exists.`);
    return Promise.resolve();
  }

  if (!target.archive) {
    return downloadFile(target.url, destPath, { force }).then(() => {
      console.log(`[DONE] ${target.name}`);
    });
  }

  const tempArchive = path.join(binDir, 'temp_' + target.name + path.extname(target.url));
  return downloadFile(target.url, tempArchive, { force: true }).then(() => {
    console.log(`[EXTRACTING] ${target.name}`);
    try {
      if (target.url.endsWith('.tar.gz')) {
        execSync(`tar -xzf "${path.basename(tempArchive)}" "${target.extractPath}"`, { cwd: binDir });
      } else if (target.url.endsWith('.zip')) {
        if (process.platform === 'win32') {
          execSync(`powershell -Command "Expand-Archive -Path '${path.basename(tempArchive)}' -DestinationPath '.' -Force"`, { cwd: binDir });
        } else {
          execSync(`unzip -o "${path.basename(tempArchive)}" "${target.extractPath}"`, { cwd: binDir });
        }
      }
      const extractedFile = path.join(binDir, target.extractPath);
      fs.renameSync(extractedFile, destPath);
      fs.unlinkSync(tempArchive);
      
      const parentDir = path.dirname(extractedFile);
      if (parentDir !== binDir && fs.existsSync(parentDir)) {
        fs.rmSync(parentDir, { recursive: true, force: true });
      }
      
      if (!destPath.endsWith('.exe')) fs.chmodSync(destPath, 0o755);
      console.log(`[DONE] ${target.name}`);
    } catch (e) {
      if (fs.existsSync(tempArchive)) fs.unlinkSync(tempArchive);
      throw e;
    }
  });
}

async function main() {
  const { forceUpdate, filterPattern } = parseCliArgs(process.argv.slice(2));
  console.log(`Setting up Tauri sidecars for Linux...${forceUpdate ? ' (update mode)' : ''}`);
  const platform = process.platform;
  const arch = process.arch;

  if (platform !== 'linux') {
    console.log("[INFO] PDM is currently focused solely on Linux (EndeavourOS / Arch Linux). Skipping non-Linux platforms.");
    return;
  }

  const targetTriple = arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';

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
    try {
      await processTarget(target, { force: forceUpdate });
    } catch (e) {
      console.error(`Failed to setup ${target.name}:`, e.message);
    }
  }

  // Also mirror to src-tauri/target/debug if directory exists (for immediate tauri dev execution)
  const targetDebugDir = path.resolve(__dirname, '../src-tauri/target/debug');
  if (fs.existsSync(targetDebugDir)) {
    const mappings = [
      { src: `pdm-aria2c-${targetTriple}`, dest: 'pdm-aria2c' },
      { src: `pdm-ffmpeg-${targetTriple}`, dest: 'pdm-ffmpeg' },
      { src: `pdm-yt-dlp-${targetTriple}`, dest: 'pdm-yt-dlp' }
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
      const tmpDestPath = `${destPath}.tmp.${process.pid}`;
      if (fs.existsSync(srcPath)) {
        try {
          fs.copyFileSync(srcPath, tmpDestPath);
          fs.chmodSync(tmpDestPath, 0o755);
          fs.renameSync(tmpDestPath, destPath);
          console.log(`[MIRROR] ${m.dest} copied to target/debug`);
        } catch (err) {
          if (fs.existsSync(tmpDestPath)) {
            fs.unlinkSync(tmpDestPath);
          }
          if (err.code === 'ETXTBSY') {
            console.log(`[INFO] ${m.dest} is currently running in target/debug (skipped active process).`);
          } else {
            console.warn(`[WARN] Could not mirror ${m.dest}:`, err.message);
          }
        }
      }
    }
  }

  console.log("Setup complete!");
}

main();
