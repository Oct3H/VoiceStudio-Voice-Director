import {
  acceptsCloneSetting,
  DEFAULT_CLONE_SETTINGS,
  type CloneSettings,
} from '@/lib/store/clone-settings';
import { parseDocument, type DirectorDocument } from './document';
import type { DirectorClip } from './generation';

const DATABASE = 'voicestudio.voice-director.v1';
const STORE = 'projects';
const KEY = 'current';
const MAX_PROJECT_BYTES = 256 * 1024 * 1024;

export interface SavedProject {
  document: DirectorDocument;
  clips: DirectorClip[];
  settings?: CloneSettings;
  reference?: { blob: Blob; name: string };
}

/** Keep corrupt or oversized browser records out of the editor and audio player. */
export function validateSavedProject(value: unknown): SavedProject {
  if (!value || typeof value !== 'object') throw new Error('director_invalid_project');
  const project = value as SavedProject;
  const document = parseDocument(JSON.stringify(project.document));
  if (!Array.isArray(project.clips) || project.clips.length > 2000) {
    throw new Error('director_invalid_project');
  }
  let bytes = 0;
  const clips = project.clips.map((clip) => {
    if (
      !clip ||
      typeof clip.segmentId !== 'string' ||
      clip.segmentId.length > 200 ||
      typeof clip.key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(clip.key) ||
      !(clip.blob instanceof Blob) ||
      !clip.blob.size ||
      typeof clip.engineId !== 'string' ||
      clip.engineId.length > 200 ||
      (clip.model !== null && (typeof clip.model !== 'string' || clip.model.length > 500)) ||
      ![clip.durationSeconds, clip.genTimeSeconds, clip.seed].every(
        (number) =>
          number === null || (typeof number === 'number' && Number.isFinite(number) && number >= 0),
      )
    ) {
      throw new Error('director_invalid_project');
    }
    bytes += clip.blob.size;
    return { ...clip };
  });
  let settings: CloneSettings | undefined;
  if (project.settings) {
    settings = { ...DEFAULT_CLONE_SETTINGS };
    for (const key of Object.keys(DEFAULT_CLONE_SETTINGS) as (keyof CloneSettings)[]) {
      if (!acceptsCloneSetting(key, project.settings[key]))
        throw new Error('director_invalid_project');
      Object.assign(settings, { [key]: project.settings[key] });
    }
  }
  if (project.reference) {
    if (
      !(project.reference.blob instanceof Blob) ||
      !project.reference.blob.size ||
      typeof project.reference.name !== 'string' ||
      project.reference.name.length > 500
    ) {
      throw new Error('director_invalid_project');
    }
    bytes += project.reference.blob.size;
  }
  if (bytes > MAX_PROJECT_BYTES) throw new Error('director_project_too_large');
  return {
    document,
    clips,
    settings,
    reference: project.reference ? { ...project.reference } : undefined,
  };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('director_storage_unavailable'));
      return;
    }
    let blocked = false;
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(new Error('director_storage_unavailable'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('director_storage_unavailable'));
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      resolve(database);
    };
  });
}

export async function saveProject(project: SavedProject): Promise<void> {
  const checked = validateSavedProject(project);
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () =>
        reject(new Error('director_storage_failed'));
      transaction.objectStore(STORE).put(checked, KEY);
    });
  } finally {
    database.close();
  }
}

export async function loadProject(): Promise<SavedProject | null> {
  const database = await openDatabase();
  try {
    return await new Promise<SavedProject | null>((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readonly');
      const request = transaction.objectStore(STORE).get(KEY);
      request.onerror = () => reject(new Error('director_storage_failed'));
      request.onsuccess = () => {
        try {
          resolve(request.result === undefined ? null : validateSavedProject(request.result));
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    database.close();
  }
}
