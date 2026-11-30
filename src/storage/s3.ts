import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface StorageConfig {
  endpoint: string; // how this server reaches storage
  publicEndpoint?: string; // how a browser reaches it (signed URLs use this)
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

// Works with any S3-compatible store: RustFS locally, AWS S3 in production.
export function createStorage(config: StorageConfig) {
  const client = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: config.region,
      forcePathStyle: true, // http://host/bucket/key, which local S3 servers need
      credentials: { accessKeyId: config.accessKey, secretAccessKey: config.secretKey },
    });
  const internal = client(config.endpoint);
  // A signed URL is only valid for the host it was signed for, so sign with
  // the public address.
  const publicClient = client(config.publicEndpoint ?? config.endpoint);

  return {
    async ensureBucket() {
      try {
        await internal.send(new HeadBucketCommand({ Bucket: config.bucket }));
      } catch {
        await internal.send(new CreateBucketCommand({ Bucket: config.bucket }));
      }
    },

    async put(key: string, body: Buffer, contentType: string) {
      await internal.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: body, ContentType: contentType }));
    },

    // A URL anyone can download from, until it expires. The bucket itself stays private.
    async signedUrl(key: string, expiresInSeconds: number) {
      const url = await getSignedUrl(publicClient, new GetObjectCommand({ Bucket: config.bucket, Key: key }), {
        expiresIn: expiresInSeconds,
      });
      return { url, expiresAt: new Date(Date.now() + expiresInSeconds * 1000) };
    },
  };
}

export type Storage = ReturnType<typeof createStorage>;
