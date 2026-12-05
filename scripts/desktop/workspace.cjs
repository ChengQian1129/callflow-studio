const { randomUUID } = require('node:crypto');
const { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync,
  statSync, unlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const PROJECT_DATA = '.callflow-studio';

function inside(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function verifyWritable(directory) {
  const probe = mkdtempSync(path.join(directory, '.studio-write-'));
  rmdirSync(probe);
}

function createWorkspaceStore(defaultDirectory, installDirectory) {
  const defaultRoot = path.resolve(defaultDirectory);
  const installRoot = realpathSync(installDirectory);
  const preferences = path.join(defaultRoot, 'workspace-selection.json');
  const defaultWorkspace = { folder: defaultRoot, dataPath: defaultRoot };

  function locate(directory) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
      throw new Error('Choose an existing project folder.');
    }
    let folder;
    try {
      folder = realpathSync(directory);
      if (!statSync(folder).isDirectory()) throw new Error();
    } catch {
      throw new Error('That project folder is unavailable. Choose an existing folder.');
    }
    if (inside(installRoot, folder)) throw new Error('Choose a folder outside the Callflow Studio installation.');
    if (folder.split(path.sep).some(part => part.toLowerCase() === PROJECT_DATA)) {
      throw new Error('Choose the project folder that contains the Callflow Studio data folder.');
    }
    if (inside(defaultRoot, folder)) {
      if (inside(folder, defaultRoot)) return defaultWorkspace;
      throw new Error('Choose the default workspace or a separate project folder.');
    }
    return { folder, dataPath: path.join(folder, PROJECT_DATA) };
  }

  function prepare(workspace) {
    if (workspace === defaultWorkspace) return workspace;
    const { folder, dataPath } = workspace;
    try {
      if (!lstatSync(dataPath, { throwIfNoEntry: false })) mkdirSync(dataPath);
      if (!lstatSync(dataPath).isDirectory() || !inside(folder, realpathSync(dataPath))) throw new Error();
      verifyWritable(dataPath);
    } catch {
      throw new Error('Callflow Studio could not write to that project folder. Choose another folder.');
    }
    return workspace;
  }

  function rememberedFolder() {
    try {
      const entry = JSON.parse(readFileSync(preferences, 'utf8'));
      if (entry.version !== 1 || typeof entry.folder !== 'string' || !path.isAbsolute(entry.folder)) throw new Error();
      return entry.folder;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Callflow Studio could not read the last project location.');
    }
  }

  function remember(folder) {
    mkdirSync(defaultRoot, { recursive: true });
    const temporary = path.join(defaultRoot, `workspace-${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, folder }) + '\n', { flag: 'wx' });
      renameSync(temporary, preferences);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  return { defaultWorkspace, locate, prepare, rememberedFolder, remember };
}

module.exports = { createWorkspaceStore };
