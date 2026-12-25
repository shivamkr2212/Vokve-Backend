import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import mongoose from 'mongoose';
import { env } from '../config/env.js';

/**
 * A nightly copy of the database, off the database's own provider (RULES
 * J5): `mongodump`, compressed, streamed straight to a private bucket and
 * never written to this machine's disk.
 *
 * Beside Atlas's snapshots, not instead of them. Those are quicker to
 * restore and exact to the moment; what they cannot survive is the Atlas
 * account itself — a lost login, an unpaid bill, a project deleted. This
 * copy is read collection by collection while members carry on, so two
 * collections in it can be a few seconds apart: run `npm run coins:audit`
 * after restoring one.
 *
 * Nothing here deletes an old copy. The bucket's own lifecycle rule does
 * that, so a stolen key to this server cannot be used to do it.
 */
export interface BackupResult {
  taken: boolean;
  /** Why not, when it was not. */
  reason?: string;
  key?: string;
  bytes?: number;
}

type Send = (key: string, body: Readable, signal?: AbortSignal) => Promise<void>;

export function isBackupConfigured(): boolean {
  return Boolean(env.BACKUP_S3_BUCKET && env.AWS_REGION && env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY);
}

const sendToBucket: Send = async (key, body, signal) => {
  const client = new S3Client({
    region: env.BACKUP_S3_REGION ?? env.AWS_REGION!,
    credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY! },
  });
  try {
    const upload = new Upload({
      client,
      params: { Bucket: env.BACKUP_S3_BUCKET!, Key: key, Body: body, ContentType: 'application/gzip', ServerSideEncryption: 'AES256' },
      partSize: 16 * 1024 * 1024,
      queueSize: 2,
    });
    signal?.addEventListener('abort', () => void upload.abort(), { once: true });
    await upload.done();
  } finally {
    client.destroy();
  }
};

export async function takeBackup(
  options: { now?: Date; signal?: AbortSignal; log?: (line: string) => void; command?: string; send?: Send; uri?: string } = {},
): Promise<BackupResult> {
  const { now = new Date(), signal, log = () => {}, command = 'mongodump', send = sendToBucket, uri = env.MONGODB_URI } = options;
  if (send === sendToBucket && !isBackupConfigured()) {
    const reason = 'BACKUP_S3_BUCKET is not set (or the AWS keys are missing), so no backup was taken';
    log(reason);
    return { taken: false, reason };
  }
  if (env.BACKUP_S3_BUCKET && env.BACKUP_S3_BUCKET === env.AWS_S3_BUCKET) {
    // That one is served to the public. A database in it is a breach.
    throw new Error('BACKUP_S3_BUCKET is the public media bucket. Use a private bucket of its own.');
  }

  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const key = `mongo/${now.toISOString().slice(0, 10)}/${mongoose.connection.name || 'database'}-${stamp}.archive.gz`;
  // The URI holds the password. On the command line any user of this machine
  // could read it off the process list, so it goes in a file only we can.
  const folder = await mkdtemp(join(tmpdir(), 'vokve-backup-'));
  try {
    const config = join(folder, 'mongodump.yaml');
    await writeFile(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
    const bytes = await dump(command, ['--config', config, '--archive', '--gzip', '--readPreference=secondaryPreferred'], key, send, signal, log);
    log(`${key} — ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    return { taken: true, key, bytes };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function dump(command: string, args: string[], key: string, send: Send, signal: AbortSignal | undefined, log: (line: string) => void): Promise<number> {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
  const body = new PassThrough();
  let bytes = 0;
  let said = '';
  child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; });
  child.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString()).slice(-4_000); });

  // The upload is only allowed to finish once mongodump has said it did: a
  // dump that dies half way also ends its output, and half a database under
  // a good name is the backup nobody finds out about until they need it.
  child.stdout.pipe(body, { end: false });
  const finished = new Promise<void>((resolve, reject) => {
    child.once('error', (err: NodeJS.ErrnoException) =>
      reject(err.code === 'ENOENT' ? new Error(`${command} is not installed on this server (MongoDB Database Tools)`) : err));
    child.once('close', code => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}: ${lastLine(said)}`))));
  }).then(
    () => {
      if (bytes === 0) throw new Error(`${command} finished without writing anything`);
      body.end();
    },
  ).catch((err: Error) => {
    body.destroy(err);
    throw err;
  });

  const [ended, sent] = await Promise.allSettled([finished, send(key, body, signal)]);
  // Mongodump's reason first: the upload's is only "the stream was destroyed".
  if (ended.status === 'rejected') throw ended.reason;
  if (sent.status === 'rejected') {
    child.kill();
    throw sent.reason;
  }
  for (const line of said.trim().split('\n').slice(-3)) if (line) log(line.slice(0, 300));
  return bytes;
}

/** Without anything that looks like a connection string, which mongodump may quote back. */
const lastLine = (text: string) => (text.trim().split('\n').at(-1) ?? '').replace(/mongodb(\+srv)?:\/\/\S+/g, 'mongodb://…').slice(0, 300);
