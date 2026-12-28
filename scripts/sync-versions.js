const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function updateCargoPackageVersion(cargoToml, version) {
  const lines = cargoToml.split(/\r?\n/);
  const eol = cargoToml.includes('\r\n') ? '\r\n' : '\n';
  let inPackageSection = false;
  let updated = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      inPackageSection = trimmed === '[package]';
      continue;
    }
    if (inPackageSection && /^version\s*=\s*".*"$/.test(trimmed)) {
      lines[i] = lines[i].replace(/^(\s*version\s*=\s*").*(".*)$/, (_, prefix, suffix) => `${prefix}${version}${suffix}`);
      updated = true;
      break;
    }
  }

  if (!updated) {
    throw new Error('Could not find version field inside [package] section of src-tauri/Cargo.toml.');
  }

  return lines.join(eol);
}

function syncVersions(rootDir = path.join(__dirname, '..'), options = {}) {
  const { updateCargoLock = true } = options;

  const pkgPath = path.join(rootDir, 'package.json');
  const tauriConfPath = path.join(rootDir, 'src-tauri/tauri.conf.json');
  const cargoTomlPath = path.join(rootDir, 'src-tauri/Cargo.toml');
  const pkgbuildPath = path.join(rootDir, 'packaging/archlinux/PKGBUILD');
  const extensionManifestPath = path.join(rootDir, 'extension/manifest.json');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
  if (!version || !SEMVER_REGEX.test(version)) {
    throw new Error(`package.json is missing a valid semver "version" field (got "${version}").`);
  }

  // 1. Update tauri.conf.json
  const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8'));
  if (Object.prototype.hasOwnProperty.call(tauriConf, 'version')) {
    tauriConf.version = version;
    fs.writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + '\n');
    console.log(`[sync-versions] Updated tauri.conf.json to version ${version}`);
  }

  // 2. Update Cargo.toml ([package] section only)
  const cargoToml = fs.readFileSync(cargoTomlPath, 'utf8');
  const updatedCargoToml = updateCargoPackageVersion(cargoToml, version);
  fs.writeFileSync(cargoTomlPath, updatedCargoToml);
  console.log(`[sync-versions] Updated Cargo.toml to version ${version}`);

  // 3. Update Cargo.lock
  if (updateCargoLock) {
    console.log(`[sync-versions] Updating Cargo.lock...`);
    childProcess.execFileSync('cargo', ['update', '-p', 'purrfect-download-manager', '--offline'], {
      cwd: path.join(rootDir, 'src-tauri'),
      stdio: 'inherit',
    });
    console.log(`[sync-versions] Updated Cargo.lock successfully.`);
  }

  // 4. Update packaging/archlinux/PKGBUILD (callback replacer avoids $ special patterns)
  if (fs.existsSync(pkgbuildPath)) {
    let pkgbuild = fs.readFileSync(pkgbuildPath, 'utf8');
    pkgbuild = pkgbuild.replace(/^pkgver=.*$/m, () => `pkgver=${version}`);
    fs.writeFileSync(pkgbuildPath, pkgbuild);
    console.log(`[sync-versions] Updated packaging/archlinux/PKGBUILD to version ${version}`);
  }

  // 5. Update extension/manifest.json
  if (fs.existsSync(extensionManifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(extensionManifestPath, 'utf8'));
    manifest.version = version;
    fs.writeFileSync(extensionManifestPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`[sync-versions] Updated extension/manifest.json to version ${version}`);
  }

  return version;
}

if (require.main === module) { // agyis: no-mutant CLI entrypoint guard
  syncVersions(); // agyis: no-mutant CLI entrypoint guard
}

module.exports = { syncVersions, updateCargoPackageVersion };
