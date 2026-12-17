// Copies the packages Tauri buries in target/release/bundle/ into
// windows/release/, with the names they ship under. Used by `npm run pack` and
// by the release workflows, so both produce exactly the same file names.

import { readFileSync, mkdirSync, copyFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundleRoot = join(root, "target", "release", "bundle");
const outDir = join(root, "release");

const { productName, version, plugins } = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
const signedRelease = process.argv.includes("--signed-release");

// What each platform ships: where Tauri puts it, how to recognise it, and the
// names it is published under (the rolling name, when there is one, always
// points at the latest release).
const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
const debArch = process.arch === "arm64" ? "arm64" : "amd64";
const PACKAGES = {
  win32: [
    {
      dir: "nsis",
      suffix: "-setup.exe",
      names: [`${productName}-Windows-${version}-setup.exe`, `${productName}-Windows-setup.exe`],
    },
    {
      dir: "msi",
      suffix: ".msi",
      names: [`${productName}-Windows-${version}.msi`, `${productName}-Windows.msi`],
    },
  ],
  linux: [
    {
      dir: "appimage",
      suffix: ".AppImage",
      names: [`Coucou-Linux-${version}-${arch}.AppImage`, `Coucou-Linux-${arch}.AppImage`],
    },
    { dir: "deb", suffix: ".deb", names: [`Coucou-Linux-${version}-${debArch}.deb`] },
    { dir: "rpm", suffix: ".rpm", names: [`Coucou-Linux-${version}-${arch}.rpm`] },
  ],
};

const packages = PACKAGES[process.platform];
if (!packages) {
  console.error(`Nothing to pack on ${process.platform}.`);
  process.exit(1);
}
if (signedRelease && (process.platform !== "win32" || !process.env.GITHUB_REPOSITORY || process.env.GITHUB_REF_NAME !== `windows-v${version}`)) {
  throw new Error("A publicação assinada exige a tag Windows correspondente à versão.");
}

function minisignKeyId(encoded, length, expectedVersion) {
  // Tauri wraps the whole Minisign file in Base64. The second line holds the
  // binary record, with an 8-byte key ID after the 2-byte algorithm identifier.
  const [, line = "", comment = ""] = Buffer.from(encoded, "base64").toString("utf8").split(/\r?\n/);
  const record = Buffer.from(line, "base64");
  if (record.length !== length) throw new Error("Arquivo de assinatura ou chave pública inválido.");
  if (expectedVersion && !comment.endsWith(`\tversion:${expectedVersion}`)) {
    throw new Error(`A versão assinada do instalador difere de ${expectedVersion}.`);
  }
  return record.subarray(2, 10);
}

const keyId = signedRelease ? minisignKeyId(plugins.updater.pubkey, 42) : null;

/** The newest file in `dir` ending with `suffix`, in case an older build is still lying around. */
function newest(dir, suffix) {
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(suffix));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  return files
    .map((f) => join(dir, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

mkdirSync(outDir, { recursive: true });
const written = [];
const platforms = {};
for (const { dir, suffix, names } of packages) {
  const built = newest(join(bundleRoot, dir), suffix);
  if (!built) {
    console.error(`No *${suffix} in ${join(bundleRoot, dir)} — run \`npm run tauri build\` first.`);
    process.exit(1);
  }
  for (const name of names) {
    const dest = join(outDir, name);
    copyFileSync(built, dest);
    written.push(dest);
  }
  if (signedRelease) {
    const [name] = names;
    const dest = join(outDir, name);
    const signature = readFileSync(`${built}.sig`, "utf8").trim();
    if (!keyId.equals(minisignKeyId(signature, 74, version))) {
      throw new Error(`A assinatura de ${name} foi gerada com uma chave diferente da chave pública configurada.`);
    }
    copyFileSync(`${built}.sig`, `${dest}.sig`);
    written.push(`${dest}.sig`);
    const asset = {
      url: plugins.updater.endpoints[0].replace(/\/latest\/download\/latest\.json$/, `/download/windows-v${version}/${name}`),
      signature,
      size: statSync(dest).size,
    };
    platforms[`windows-${arch}-${dir}`] = asset;
    if (dir === "nsis") platforms[`windows-${arch}`] = asset;
  }
}
if (signedRelease) {
  const manifest = join(outDir, "latest.json");
  writeFileSync(manifest, `${JSON.stringify({ version, platforms }, null, 2)}\n`);
  written.push(manifest);
}

console.log("\n  Packages ready\n");
for (const f of written) {
  const mb = (statSync(f).size / 1024 / 1024).toFixed(2);
  console.log(`  ${f}  (${mb} MB)`);
}
console.log();
