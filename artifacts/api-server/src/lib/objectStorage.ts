import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { File, Storage } from '@google-cloud/storage';
import { Client } from '@replit/object-storage';
import { db } from '@workspace/db';
import { sql } from 'drizzle-orm';

import {
  canAccessObject,
  getObjectAclPolicy,
  ObjectAclPolicy,
  ObjectPermission,
  setObjectAclPolicy,
} from './objectAcl';

const REPLIT_SIDECAR_ENDPOINT = 'http://127.0.0.1:1106';
const isReplitEnv = Boolean(process.env.REPL_ID);

export const objectStorageClient = new Storage({
  credentials: {
    audience: 'replit',
    subject_token_type: 'access_token',
    token_url: `${REPLIT_SIDECAR_ENDPOINT}/token`,
    type: 'external_account',
    credential_source: {
      url: `${REPLIT_SIDECAR_ENDPOINT}/credential`,
      format: {
        type: 'json',
        subject_token_field_name: 'access_token',
      },
    },
    universe_domain: 'googleapis.com',
  },
  projectId: '',
});

const appStorageClient = isReplitEnv ? new Client() : null;

async function ensureStorageTable(): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS app_storage_files (
      object_path TEXT PRIMARY KEY,
      content_base64 TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function neonSaveFile(objectPath: string, buffer: Buffer, contentType: string): Promise<void> {
  await ensureStorageTable();
  const base64 = buffer.toString('base64');
  const safeType = contentType || 'application/octet-stream';
  await db.execute(sql`
    INSERT INTO app_storage_files (object_path, content_base64, content_type, size_bytes, updated_at)
    VALUES (${objectPath}, ${base64}, ${safeType}, ${buffer.length}, NOW())
    ON CONFLICT (object_path)
    DO UPDATE SET content_base64 = EXCLUDED.content_base64,
                  content_type = EXCLUDED.content_type,
                  size_bytes = EXCLUDED.size_bytes,
                  updated_at = NOW()
  `);
}

async function neonReadFile(objectPath: string): Promise<Buffer> {
  await ensureStorageTable();
  const res = await db.execute(sql`
    SELECT content_base64 FROM app_storage_files WHERE object_path = ${objectPath} LIMIT 1
  `);
  const rows = (res as any).rows || res;
  if (!rows || rows.length === 0) {
    throw new ObjectNotFoundError();
  }
  return Buffer.from(rows[0].content_base64, 'base64');
}

async function neonDeleteFile(objectPath: string): Promise<void> {
  await ensureStorageTable();
  await db.execute(sql`
    DELETE FROM app_storage_files WHERE object_path = ${objectPath}
  `);
}

export class ObjectNotFoundError extends Error {
  constructor() {
    super('Object not found');
    this.name = 'ObjectNotFoundError';
    Object.setPrototypeOf(this, ObjectNotFoundError.prototype);
  }
}

export class ObjectStorageService {
  constructor() {}

  getPublicObjectSearchPaths(): Array<string> {
    const pathsStr = process.env.PUBLIC_OBJECT_SEARCH_PATHS || '';
    const paths = Array.from(
      new Set(
        pathsStr
          .split(',')
          .map((path) => path.trim())
          .filter((path) => path.length > 0),
      ),
    );
    return paths.length > 0 ? paths : ['/public'];
  }

  getPrivateObjectDir(): string {
    return process.env.PRIVATE_OBJECT_DIR || '/private';
  }

  async searchPublicObject(filePath: string): Promise<File | null> {
    if (!isReplitEnv) return null;
    for (const searchPath of this.getPublicObjectSearchPaths()) {
      const fullPath = `${searchPath}/${filePath}`;
      const { bucketName, objectName } = parseObjectPath(fullPath);
      const bucket = objectStorageClient.bucket(bucketName);
      const file = bucket.file(objectName);
      const [exists] = await file.exists();
      if (exists) return file;
    }
    return null;
  }

  async downloadObject(file: File, cacheTtlSec: number = 3600): Promise<Response> {
    const [metadata] = await file.getMetadata();
    const aclPolicy = await getObjectAclPolicy(file);
    const isPublic = aclPolicy?.visibility === 'public';
    const nodeStream = file.createReadStream();
    const webStream = Readable.toWeb(nodeStream) as ReadableStream;
    const headers: Record<string, string> = {
      'Content-Type': (metadata.contentType as string) || 'application/octet-stream',
      'Cache-Control': `${isPublic ? 'public' : 'private'}, max-age=${cacheTtlSec}`,
    };
    if (metadata.size) {
      headers['Content-Length'] = String(metadata.size);
    }
    return new Response(webStream, { headers });
  }

  async getObjectEntityFile(objectPath: string): Promise<File> {
    if (!isReplitEnv) throw new ObjectNotFoundError();
    if (!objectPath.startsWith('/objects/')) throw new ObjectNotFoundError();
    const parts = objectPath.slice(1).split('/');
    if (parts.length < 2) throw new ObjectNotFoundError();
    const entityId = parts.slice(1).join('/');
    let entityDir = this.getPrivateObjectDir();
    if (!entityDir.endsWith('/')) entityDir = `${entityDir}/`;
    const objectEntityPath = `${entityDir}${entityId}`;
    const { bucketName, objectName } = parseObjectPath(objectEntityPath);
    const bucket = objectStorageClient.bucket(bucketName);
    const objectFile = bucket.file(objectName);
    const [exists] = await objectFile.exists();
    if (!exists) throw new ObjectNotFoundError();
    return objectFile;
  }

  private getPrivateObjectName(objectPath: string): string {
    if (!objectPath.startsWith('/objects/')) throw new ObjectNotFoundError();
    const entityId = objectPath.slice('/objects/'.length);
    if (!entityId) throw new ObjectNotFoundError();
    const privateObjectDir = this.getPrivateObjectDir();
    return parseObjectPath(`${privateObjectDir}/${entityId}`).objectName;
  }

  async downloadObjectEntityBuffer(objectPath: string): Promise<Buffer> {
    return await neonReadFile(objectPath);
  }

  normalizeObjectEntityPath(rawPath: string): string {
    if (!rawPath.startsWith('https://storage.googleapis.com/')) return rawPath;
    const url = new URL(rawPath);
    const rawObjectPath = url.pathname;
    let objectEntityDir = this.getPrivateObjectDir();
    if (!objectEntityDir.endsWith('/')) objectEntityDir = `${objectEntityDir}/`;
    if (!rawObjectPath.startsWith(objectEntityDir)) return rawObjectPath;
    const entityId = rawObjectPath.slice(objectEntityDir.length);
    return `/objects/${entityId}`;
  }

  async trySetObjectEntityAclPolicy(rawPath: string, aclPolicy: ObjectAclPolicy): Promise<string> {
    const normalizedPath = this.normalizeObjectEntityPath(rawPath);
    return normalizedPath;
  }

  async canAccessObjectEntity({
    userId,
    objectFile,
    requestedPermission,
  }: {
    userId?: string;
    objectFile: File;
    requestedPermission?: ObjectPermission;
  }): Promise<boolean> {
    return canAccessObject({
      userId,
      objectFile,
      requestedPermission: requestedPermission ?? ObjectPermission.READ,
    });
  }

  async listPublicObjects(folder: string): Promise<Array<{
    name: string;
    objectPath: string;
    size: number;
    updatedAt: string;
  }>> {
    await ensureStorageTable();
    const prefix = `/public-objects/${folder}/`;
    const res = await db.execute(sql`
      SELECT object_path, size_bytes, updated_at FROM app_storage_files
      WHERE object_path LIKE ${prefix + '%'}
      ORDER BY updated_at DESC
    `);
    const rows = (res as any).rows || res;
    return (rows || []).map((row: any) => ({
      name: String(row.object_path).slice(prefix.length),
      objectPath: row.object_path,
      size: Number(row.size_bytes) || 0,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : '',
    }));
  }

  async uploadPublicObjectBuffer(
    folder: string,
    filename: string,
    buffer: Buffer,
    contentType: string,
  ): Promise<string> {
    const objectPath = `/public-objects/${folder}/${filename}`;
    await neonSaveFile(objectPath, buffer, contentType);
    return objectPath;
  }

  async getPublicObjectFile(subPath: string): Promise<File> {
    throw new ObjectNotFoundError();
  }

  async downloadPublicObjectBuffer(subPath: string): Promise<Buffer> {
    return await neonReadFile(`/public-objects/${subPath}`);
  }

  async uploadObjectEntityBuffer(buffer: Buffer, contentType: string): Promise<string> {
    const objectId = randomUUID();
    const objectPath = `/objects/uploads/${objectId}`;
    await neonSaveFile(objectPath, buffer, contentType);
    return objectPath;
  }

  async deleteObjectEntity(objectPath: string): Promise<void> {
    await neonDeleteFile(objectPath);
  }
}

function parseObjectPath(path: string): {
  bucketName: string;
  objectName: string;
} {
  if (!path.startsWith('/')) path = `/${path}`;
  const pathParts = path.split('/');
  if (pathParts.length < 3) {
    throw new Error('Invalid path: must contain at least a bucket name');
  }
  return {
    bucketName: pathParts[1],
    objectName: pathParts.slice(2).join('/'),
  };
}
