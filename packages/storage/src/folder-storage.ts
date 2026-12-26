import { invalidWorkspaceIdFailure, storageFailure } from '@noutynotes/application';
import type { WorkspaceAssets, WorkspaceStorage, WorkspaceStorageIssue, WorkspaceStorageResult, WorkspaceSummary } from '@noutynotes/application';
import { isValidAssetRef, isValidId } from '@noutynotes/domain';
import type { AssetRef, Workspace, WorkspaceId } from '@noutynotes/domain';

import { parseWorkspace, serializeWorkspace, WORKSPACE_README } from './workspace-codec';
import type { TextFiles } from './text-files';

/** Acceso de bajo nivel a un paquete, apto para File System Access y dobles de prueba. */
export interface WorkspaceDirectory {
  listPaths(): Promise<readonly string[]>;
  read(path: string): Promise<Uint8Array | undefined>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** El adaptador web coordina operaciones conocidas de la misma carpeta entre pestañas del origen. */
  withExclusive?<T>(action: () => Promise<T>, ifAvailable?: boolean): Promise<T>;
}

export interface FolderPort {
  permission(): Promise<boolean>;
  folders(): Promise<readonly { readonly key: string; readonly folder: WorkspaceDirectory }[]>;
  createFolder(key: string): Promise<WorkspaceDirectory>;
}

const MANIFEST = '.nouty/workspace.yaml';
const TRANSACTION = '.nouty-transaction.json';
const DELETED = '.nouty-deleted';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const managedPath = (path: string): boolean => path === MANIFEST || path === '.nouty/layout.yaml'
  || path === '.nouty/relations.yaml' || path === '.nouty/trash.yaml' || path === '.nouty/archive.yaml' || path === WORKSPACE_README || /^cards\/[a-z0-9_-]+\.md$/.test(path)
  || /^boards\/[a-z0-9_-]+\.md$/.test(path);

export interface Transaction {
  readonly version: 1;
  readonly committed: boolean;
  readonly old: Readonly<Record<string, string | null>>;
}

export type TransactionMarkerInspection =
  | { readonly kind: 'valid'; readonly transaction: Transaction }
  | { readonly kind: 'invalid' | 'incompatible-version'; readonly reason: 'encoding' | 'json' | 'shape' | 'version' | 'entries' | 'duplicate-keys' };

/** JSON.parse conserva solo la última clave repetida. Recorremos el JSON ya validado para rechazar
 * duplicados antes de aplicar el rollback, sin prohibir marcadores v1 con espacios legítimos. */
function hasDuplicateJsonKeys(text: string): boolean {
  let index = 0;
  let duplicate = false;
  const skipSpace = () => { while (/\s/.test(text[index] ?? '') && index < text.length) index += 1; };
  const readString = (): string => {
    const start = index++;
    while (index < text.length) {
      if (text[index] === '\\') index += 2;
      else if (text[index++] === '"') break;
    }
    return JSON.parse(text.slice(start, index)) as string;
  };
  const readValue = (): void => {
    skipSpace();
    if (text[index] === '{') {
      index += 1;
      const keys = new Set<string>();
      skipSpace();
      while (text[index] !== '}') {
        const key = readString();
        if (keys.has(key)) duplicate = true;
        keys.add(key);
        skipSpace(); index += 1; // dos puntos
        readValue(); skipSpace();
        if (text[index] === ',') { index += 1; skipSpace(); }
      }
      index += 1;
    } else if (text[index] === '[') {
      index += 1; skipSpace();
      while (text[index] !== ']') {
        readValue(); skipSpace();
        if (text[index] === ',') { index += 1; skipSpace(); }
      }
      index += 1;
    } else if (text[index] === '"') readString();
    else while (index < text.length && !/[\s,}\]]/.test(text[index] ?? '')) index += 1;
  };
  readValue();
  return duplicate;
}

/** Diagnóstico puro del marcador, sin acceder al Workspace ni escribir archivos. */
export function inspectTransactionMarker(bytes: Uint8Array): TransactionMarkerInspection {
  let text: string;
  try { text = decoder.decode(bytes); } catch { return { kind: 'invalid', reason: 'encoding' }; }
  let marker: unknown;
  try { marker = JSON.parse(text); } catch { return { kind: 'invalid', reason: 'json' }; }
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return { kind: 'invalid', reason: 'shape' };
  const transaction = marker as Transaction;
  if (transaction.version !== 1) return { kind: typeof transaction.version === 'number' && transaction.version > 1 ? 'incompatible-version' : 'invalid', reason: 'version' };
  if (typeof transaction.committed !== 'boolean' || typeof transaction.old !== 'object' || transaction.old === null || Array.isArray(transaction.old)) return { kind: 'invalid', reason: 'shape' };
  if (Object.keys(transaction).some((key) => !['version', 'committed', 'old'].includes(key))) return { kind: 'invalid', reason: 'shape' };
  if (Object.entries(transaction.old).some(([path, old]) => !managedPath(path) || (typeof old !== 'string' && old !== null))) return { kind: 'invalid', reason: 'entries' };
  if (hasDuplicateJsonKeys(text)) return { kind: 'invalid', reason: 'duplicate-keys' };
  return { kind: 'valid', transaction };
}

type Package = { readonly folder: WorkspaceDirectory; readonly files: TextFiles; readonly workspace: Workspace; readonly fingerprint: string };

/**
 * Incidencia de lectura ya clasificada (ADR 0010, Paquete 1 del incidente de integridad): se lanza
 * en vez de un `Error` plano para que `list()`/`open()` puedan devolverla tal cual en vez de
 * colapsarla en el único código genérico `invalid-stored-data` que tenían antes. Nunca lleva bytes
 * ni contenido de archivos — solo el código/ruta/mensaje ya seguros que ya produce `parseWorkspace`
 * u otras comprobaciones de esta misma clase.
 */
class FolderReadFailure extends Error {
  constructor(readonly issue: WorkspaceStorageIssue) { super(issue.message); this.name = 'FolderReadFailure'; }
}

function success<T>(value: T): WorkspaceStorageResult<T> { return { ok: true, value }; }
function error<T>(code: 'invalid-stored-data' | 'permission-denied' | 'external-change' | 'io-failure', path: string, message: string): WorkspaceStorageResult<T> {
  return storageFailure(code, path, message);
}
function saveError<T>(cause: unknown): WorkspaceStorageResult<T> {
  if (cause instanceof MarkerVerificationFailure) return error('io-failure', 'recovery-marker',
    'No se pudo verificar el marcador de recuperación. No se modificaron documentos; conserva la carpeta y revisa el marcador antes de reintentar.');
  const name = typeof cause === 'object' && cause !== null && 'name' in cause && typeof cause.name === 'string' ? cause.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return error('permission-denied', 'folder', 'La carpeta retiró el permiso de escritura. Vuelve a seleccionarla.');
  }
  if (name === 'NotFoundError') {
    return error('io-failure', 'folder', 'No se encontró la ruta de la carpeta durante el guardado. Vuelve a seleccionarla para recuperar el acceso.');
  }
  return error('io-failure', 'workspace', 'No se pudo guardar el workspace; comprueba la recuperación de la carpeta.');
}
class MarkerVerificationFailure extends Error {}
function fingerprint(files: TextFiles): string { return JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))); }
function summary(workspace: Workspace): WorkspaceSummary { return { id: workspace.id, name: workspace.metadata.name }; }

/**
 * Convierte el fallo de `#packages()`/`#read()` en el resultado real (ADR 0010, Paquete 1): una
 * `FolderReadFailure` ya viene clasificada y se devuelve tal cual. Cualquier otra excepción es una
 * causa todavía no identificada — se informa como fallo de lectura (`io-failure`), nunca como «datos
 * inválidos», para no afirmar corrupción sin haberla demostrado.
 */
function readFailure<T>(cause: unknown): WorkspaceStorageResult<T> {
  if (cause instanceof FolderReadFailure) return { ok: false, issues: [cause.issue] };
  return error('io-failure', 'folder', 'No se pudo comprobar la carpeta. Si había una recuperación pendiente, conserva el marcador y revisa los archivos antes de volver a guardar.');
}

/**
 * Puerto de workspaces sobre una carpeta elegida por el usuario. Solo reescribe documentos de texto
 * gestionados; los bytes bajo assets/ nunca se leen ni modifican. La transacción guarda una copia
 * recuperable de los documentos que cambiarán antes de tocarlos.
 */
export class FolderStorage implements WorkspaceStorage, WorkspaceAssets {
  readonly #baseline = new Map<string, string>();
  #recoveryRequired = false;
  /** UI de reanudación: ninguna lectura recupera transacciones sin una apertura manual explícita. */
  constructor(readonly port: FolderPort, private readonly options: { readonly readRecovery?: 'automatic' | 'defer' } = {}) {}
  get recoveryRequired(): boolean { return this.#recoveryRequired; }

  async #requireCleanRead(folder: WorkspaceDirectory): Promise<void> {
    if (await folder.read(TRANSACTION) !== undefined) {
      this.#recoveryRequired = true;
      throw new FolderReadFailure({ code: 'recovery-pending', path: 'folder',
        message: 'Hay una recuperación pendiente: la carpeta tiene cambios de una sesión anterior sin confirmar.' });
    }
  }

  async #allowed<T>(): Promise<WorkspaceStorageResult<T> | null> {
    try { return await this.port.permission() ? null : error('permission-denied', 'folder', 'El navegador no concedió acceso de lectura y escritura a la carpeta.'); }
    catch { return error('permission-denied', 'folder', 'No se pudo comprobar el permiso de la carpeta.'); }
  }

  async #recover(folder: WorkspaceDirectory): Promise<void> {
    const bytes = await folder.read(TRANSACTION);
    if (!bytes) return;
    // Nunca se incluye el propio marcador (lleva el texto previo de archivos) en el mensaje: solo se
    // informa de que no se pudo interpretar, nunca su contenido.
    const invalidMarker = () => new FolderReadFailure({ code: 'invalid-stored-data', path: 'recovery-marker',
      message: 'El marcador de recuperación no se puede interpretar. No se modificó nada.' });
    const inspected = inspectTransactionMarker(bytes);
    if (inspected.kind !== 'valid') throw invalidMarker();
    const { transaction } = inspected;
    // Un marcador no confiable se valida entero antes de tocar un solo archivo. Esto protege también
    // el caso committed: no se descarta un marcador mal formado que aún puede contener evidencia.
    const previous = Object.entries(transaction.old);
    if (!transaction.committed) {
      for (const [path, old] of previous) {
        if (old === null) await folder.remove(path);
        else await folder.write(path, encoder.encode(old));
      }
    }
    await folder.remove(TRANSACTION);
  }

  async #read(folder: WorkspaceDirectory): Promise<Package | null> {
    if (this.options.readRecovery === 'defer') await this.#requireCleanRead(folder);
    else await this.#recover(folder);
    const paths = await folder.listPaths();
    if (paths.includes(DELETED) || !paths.includes(MANIFEST)) return null;
    const entries: [string, string][] = [];
    for (const path of paths) {
      if (path === TRANSACTION || path === DELETED || path.startsWith('assets/')) continue;
      const bytes = await folder.read(path);
      if (bytes === undefined) {
        throw new FolderReadFailure({ code: 'invalid-stored-data', path, message: `Desapareció «${path}» durante la lectura. No se modificó nada.` });
      }
      entries.push([path, decoder.decode(bytes)]);
    }
    const files = Object.fromEntries(entries);
    const parsed = parseWorkspace(files);
    if (!parsed.ok) {
      throw new FolderReadFailure({ code: 'invalid-stored-data', path: 'workspace', message: 'El paquete no es un workspace v1 válido.', details: parsed.issues });
    }
    if (this.options.readRecovery === 'defer') await this.#requireCleanRead(folder);
    return { folder, files, workspace: parsed.value, fingerprint: fingerprint(files) };
  }

  async #packages(): Promise<readonly Package[]> {
    const folders = await this.port.folders();
    const found: Package[] = [];
    for (const { folder } of folders) {
      const read = await this.#read(folder);
      if (read) found.push(read);
    }
    const ids = new Set<string>();
    for (const item of found) {
      if (ids.has(item.workspace.id)) {
        throw new FolderReadFailure({ code: 'duplicate-workspace-id', path: 'folder',
          message: `Hay más de una carpeta con el mismo proyecto («${item.workspace.id}»). No se modificó nada.` });
      }
      ids.add(item.workspace.id);
    }
    return found;
  }

  async #commit(folder: WorkspaceDirectory, previous: TextFiles, next: TextFiles): Promise<void> {
    if (folder.withExclusive) return folder.withExclusive(() => this.#commitUnlocked(folder, previous, next));
    return this.#commitUnlocked(folder, previous, next);
  }

  async #commitUnlocked(folder: WorkspaceDirectory, previous: TextFiles, next: TextFiles): Promise<void> {
    const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
      .filter((path) => previous[path] !== next[path])
      .sort((a, b) => (a === MANIFEST ? 1 : b === MANIFEST ? -1 : a.localeCompare(b)));
    if (changed.length === 0) return;
    const old = Object.fromEntries(changed.map((path) => [path, previous[path] ?? null]));
    const marker: Transaction = { version: 1, committed: false, old };
    const markerBytes = encoder.encode(JSON.stringify(marker));
    if (inspectTransactionMarker(markerBytes).kind !== 'valid') throw new MarkerVerificationFailure();
    try { await folder.write(TRANSACTION, markerBytes); }
    catch (cause) {
      const name = typeof cause === 'object' && cause !== null && 'name' in cause ? cause.name : null;
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError') throw cause;
      throw new MarkerVerificationFailure();
    }
    let stored: Uint8Array | undefined;
    try { stored = await folder.read(TRANSACTION); } catch { throw new MarkerVerificationFailure(); }
    if (!stored || stored.length !== markerBytes.length || stored.some((byte, index) => byte !== markerBytes[index])
      || inspectTransactionMarker(stored).kind !== 'valid') throw new MarkerVerificationFailure();
    try {
      for (const path of changed) {
        const text = next[path];
        if (text === undefined) await folder.remove(path);
        else await folder.write(path, encoder.encode(text));
      }
      await folder.write(TRANSACTION, encoder.encode(JSON.stringify({ ...marker, committed: true })));
      await folder.remove(TRANSACTION);
    } catch (cause) {
      try { await this.#recover(folder); } catch { /* Se conserva el marcador para recuperar al reconectar. */ }
      throw cause;
    }
  }

  async list(): Promise<WorkspaceStorageResult<readonly WorkspaceSummary[]>> {
    const denied = await this.#allowed<readonly WorkspaceSummary[]>();
    if (denied) return denied;
    try { return success((await this.#packages()).map((item) => summary(item.workspace)).sort((a, b) => a.id.localeCompare(b.id))); }
    catch (cause) { return readFailure<readonly WorkspaceSummary[]>(cause); }
  }

  async open(id: WorkspaceId): Promise<WorkspaceStorageResult<Workspace>> {
    if (!isValidId(id)) return invalidWorkspaceIdFailure(id, 'id');
    const denied = await this.#allowed<Workspace>();
    if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === id);
      if (!found) return storageFailure('workspace-not-found', 'id', `No existe el workspace "${id}".`);
      const baseline = this.#baseline.get(id);
      if (baseline !== undefined && baseline !== found.fingerprint) return error('external-change', 'id', 'La carpeta cambió fuera de NoutyNotes. Reconecta para cargar la versión actual.');
      this.#baseline.set(id, found.fingerprint);
      return success(found.workspace);
    } catch (cause) { return readFailure<Workspace>(cause); }
  }

  /** Carpeta de un workspace para operar con sus assets (ADR 0015). */
  async #assetFolder(id: WorkspaceId, ref: AssetRef): Promise<WorkspaceStorageResult<WorkspaceDirectory>> {
    if (!isValidId(id)) return invalidWorkspaceIdFailure(id, 'id');
    if (!isValidAssetRef(ref) || !ref.startsWith('assets/')) return storageFailure('invalid-asset', 'ref', 'La ruta del asset debe estar bajo assets/.');
    const denied = await this.#allowed<WorkspaceDirectory>();
    if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === id);
      if (!found) return storageFailure('workspace-not-found', 'id', `No existe el workspace "${id}".`);
      return { ok: true, value: found.folder };
    } catch { return error('invalid-stored-data', 'id', 'No se pudo leer el workspace.'); }
  }

  /** Crea un asset nuevo; nunca sobrescribe uno existente (ADR 0015). */
  async writeAsset(id: WorkspaceId, ref: AssetRef, bytes: Uint8Array): Promise<WorkspaceStorageResult<null>> {
    const folder = await this.#assetFolder(id, ref);
    if (!folder.ok) return { ok: false, issues: folder.issues };
    const directory = folder.value;
    try {
      const write = async (): Promise<WorkspaceStorageResult<null>> => {
        if (await directory.read(ref) !== undefined) return storageFailure('asset-conflict', 'ref', `Ya existe ${ref}.`);
        await directory.write(ref, bytes.slice());
        return { ok: true, value: null };
      };
      return directory.withExclusive ? await directory.withExclusive(write) : await write();
    } catch { return error('io-failure', 'ref', 'No se pudo copiar la imagen a la carpeta.'); }
  }

  async readAsset(id: WorkspaceId, ref: AssetRef): Promise<WorkspaceStorageResult<Uint8Array>> {
    const folder = await this.#assetFolder(id, ref);
    if (!folder.ok) return { ok: false, issues: folder.issues };
    try {
      const bytes = await folder.value.read(ref);
      return bytes ? { ok: true, value: bytes } : error('io-failure', 'ref', `No existe ${ref}.`);
    } catch { return error('io-failure', 'ref', 'No se pudo leer la imagen.'); }
  }

  /** Rutas bajo assets/ de la carpeta del espacio (ADR 0022), en orden; no lee los binarios. */
  async listAssets(id: WorkspaceId): Promise<WorkspaceStorageResult<readonly string[]>> {
    if (!isValidId(id)) return invalidWorkspaceIdFailure(id, 'id');
    const denied = await this.#allowed<readonly string[]>();
    if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === id);
      if (!found) return storageFailure('workspace-not-found', 'id', `No existe el workspace "${id}".`);
      const paths = await found.folder.listPaths();
      return { ok: true, value: paths.filter((path) => path.startsWith('assets/') && isValidAssetRef(path)).sort() };
    } catch { return error('io-failure', 'id', 'No se pudo listar la carpeta assets.'); }
  }

  /** Borra un asset: los liberados al purgar de la Papelera o los que la biblioteca confirma sin uso (ADR 0022). */
  async removeAsset(id: WorkspaceId, ref: AssetRef): Promise<WorkspaceStorageResult<null>> {
    const folder = await this.#assetFolder(id, ref);
    if (!folder.ok) return { ok: false, issues: folder.issues };
    try {
      const remove = () => folder.value.remove(ref);
      if (folder.value.withExclusive) await folder.value.withExclusive(remove);
      else await remove();
      return { ok: true, value: null };
    } catch { return error('io-failure', 'ref', 'No se pudo borrar la imagen.'); }
  }

  /** Reconocer explícitamente cambios externos tras mostrar el conflicto al usuario. */
  acknowledgeExternalChange(id: WorkspaceId): void { this.#baseline.delete(id); }

  async exportDocuments(id: WorkspaceId): Promise<WorkspaceStorageResult<TextFiles>> {
    if (!isValidId(id)) return invalidWorkspaceIdFailure(id, 'id');
    const denied = await this.#allowed<TextFiles>(); if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === id);
      if (!found) return storageFailure('workspace-not-found', 'id', 'No existe el proyecto.');
      return success({ ...found.files });
    } catch { return error('io-failure', 'documents', 'No se pudieron leer los documentos del proyecto.'); }
  }

  async create(workspace: Workspace, documents?: TextFiles): Promise<WorkspaceStorageResult<WorkspaceSummary>> {
    const serialized = serializeWorkspace(workspace, documents);
    if (!serialized.ok) return storageFailure('invalid-workspace', 'workspace', 'Workspace inválido.', serialized.issues);
    const denied = await this.#allowed<WorkspaceSummary>();
    if (denied) return denied;
    try {
      const folders = await this.port.folders();
      if ((await this.#packages()).some((item) => item.workspace.id === workspace.id)) return storageFailure('workspace-already-exists', 'workspace', 'Ya existe el workspace.');
      const names = new Set(folders.map((item) => item.key));
      let key: string = workspace.id;
      for (let index = 2; names.has(key); index += 1) key = `${workspace.id}-${index}`;
      const folder = await this.port.createFolder(key);
      await this.#commit(folder, {}, serialized.value);
      this.#baseline.set(workspace.id, fingerprint(serialized.value));
      return success(summary(workspace));
    } catch { return error('io-failure', 'workspace', 'No se pudo crear el workspace en la carpeta.'); }
  }

  async save(workspace: Workspace): Promise<WorkspaceStorageResult<WorkspaceSummary>> {
    const serialized = serializeWorkspace(workspace);
    if (!serialized.ok) return storageFailure('invalid-workspace', 'workspace', 'Workspace inválido.', serialized.issues);
    const denied = await this.#allowed<WorkspaceSummary>();
    if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === workspace.id);
      if (!found) return storageFailure('workspace-not-found', 'workspace', 'No existe el workspace.');
      const baseline = this.#baseline.get(workspace.id);
      if (baseline === undefined || baseline !== found.fingerprint) return error('external-change', 'workspace', 'La carpeta cambió o aún no se abrió en esta sesión. Reconecta antes de guardar.');
      const next = serializeWorkspace(workspace, found.files);
      if (!next.ok) return storageFailure('invalid-stored-data', 'workspace', 'El paquete previo no se puede actualizar.', next.issues);
      await this.#commit(found.folder, found.files, next.value);
      this.#baseline.set(workspace.id, fingerprint(next.value));
      return success(summary(workspace));
    } catch (cause) { return saveError(cause); }
  }

  async rename(from: WorkspaceId, to: WorkspaceId): Promise<WorkspaceStorageResult<WorkspaceSummary>> {
    if (!isValidId(from)) return invalidWorkspaceIdFailure(from, 'from');
    if (!isValidId(to)) return invalidWorkspaceIdFailure(to, 'to');
    const denied = await this.#allowed<WorkspaceSummary>();
    if (denied) return denied;
    try {
      const all = await this.#packages();
      const found = all.find((item) => item.workspace.id === from);
      if (!found) return storageFailure('workspace-not-found', 'from', 'No existe el workspace.');
      if (from === to) return success(summary(found.workspace));
      if (all.some((item) => item.workspace.id === to)) return storageFailure('workspace-already-exists', 'to', 'El destino ya existe.');
      if (this.#baseline.has(from) && this.#baseline.get(from) !== found.fingerprint) return error('external-change', 'from', 'La carpeta cambió fuera de NoutyNotes.');
      const workspace = { ...found.workspace, id: to };
      const next = serializeWorkspace(workspace, found.files);
      if (!next.ok) return storageFailure('invalid-stored-data', 'from', 'No se pudo renombrar el paquete.', next.issues);
      await this.#commit(found.folder, found.files, next.value);
      this.#baseline.delete(from);
      this.#baseline.set(to, fingerprint(next.value));
      return success(summary(workspace));
    } catch { return error('io-failure', 'from', 'No se pudo renombrar el workspace.'); }
  }

  async delete(id: WorkspaceId): Promise<WorkspaceStorageResult<null>> {
    if (!isValidId(id)) return invalidWorkspaceIdFailure(id, 'id');
    const denied = await this.#allowed<null>();
    if (denied) return denied;
    try {
      const found = (await this.#packages()).find((item) => item.workspace.id === id);
      if (!found) return storageFailure('workspace-not-found', 'id', 'No existe el workspace.');
      if (this.#baseline.has(id) && this.#baseline.get(id) !== found.fingerprint) return error('external-change', 'id', 'La carpeta cambió fuera de NoutyNotes.');
      // Borrado recuperable: un marcador único hace que la app deje de listar la carpeta.
      await found.folder.write(DELETED, encoder.encode('1'));
      this.#baseline.delete(id);
      return success(null);
    } catch { return error('io-failure', 'id', 'No se pudo quitar el workspace de la lista.'); }
  }
}
