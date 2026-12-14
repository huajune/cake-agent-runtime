const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.realpathSync(path.resolve(__dirname, '../..'));
const secretsDir = path.join(os.homedir(), '.config/cake-agent-runtime');

function readPrivateConfig(filename, directory = secretsDir) {
  const file = path.join(directory, filename);
  for (const p of [directory, file]) {
    const st = fs.lstatSync(p);
    if (
      st.uid !== process.getuid() ||
      st.mode & 0o077 ||
      (p === file ? !st.isFile() : !st.isDirectory())
    )
      throw Error('Private file required');
  }
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.workspace !== root) throw Error('Wrong workspace');
  return config;
}

module.exports = { readPrivateConfig, secretsDir };
