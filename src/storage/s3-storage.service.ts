import { randomUUID } from 'node:crypto';

import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvironmentVariables } from '../config/env.validation';
import { providerErrorLog } from '../logging/provider-error';
import {
  IMAGE_CONTENT_TYPES,
  type ImageContentType,
} from './image-upload.constants';

export interface StoredObject {
  key: string;
  url: string;
}

export interface UploadRequest {
  body: Buffer;
  contentType: ImageContentType;
  prefix?: string;
}

// Without limits a stalled PUT outlives Heroku's 30 s router timeout and may
// still store the image after the manager saw a failure. requestTimeout is
// socket idle time, so a slow but moving upload is not cut off.
export const S3_REQUEST_HANDLER = {
  connectionTimeout: 3_000,
  requestTimeout: 8_000,
} as const;
export const S3_MAX_ATTEMPTS = 2;

@Injectable()
export class S3StorageService implements OnModuleDestroy {
  private readonly logger = new Logger(S3StorageService.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly region: string;
  private readonly publicBaseUrl?: string;

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    this.region = config.get('AWS_REGION', { infer: true });
    this.bucket = config.get('AWS_S3_BUCKET', { infer: true });
    this.publicBaseUrl = config.get('AWS_S3_PUBLIC_BASE_URL', { infer: true });

    this.client = new S3Client({
      region: this.region,
      maxAttempts: S3_MAX_ATTEMPTS,
      requestHandler: S3_REQUEST_HANDLER,
    });
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }

  async upload({
    body,
    contentType,
    prefix,
  }: UploadRequest): Promise<StoredObject> {
    const key = this.buildKey(contentType, prefix);

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch (error) {
      // A PUT that timed out or lost its response may still have stored the
      // object, and no caller knows its key. Deleting a missing key succeeds,
      // so the delete is always safe; it is not awaited, so the failure is
      // answered without waiting out a second round of S3 time limits.
      void this.removeAfterFailedPut(key);
      throw error;
    }

    return { key, url: this.publicUrl(key) };
  }

  async remove(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  private async removeAfterFailedPut(key: string): Promise<void> {
    try {
      await this.remove(key);
    } catch (error) {
      this.logger.error(
        { key, ...providerErrorLog(error) },
        'The object of a failed upload was not removed',
      );
    }
  }

  publicUrl(key: string): string {
    const base =
      this.publicBaseUrl && this.publicBaseUrl.length > 0
        ? this.publicBaseUrl.replace(/\/+$/, '')
        : `https://${this.bucket}.s3.${this.region}.amazonaws.com`;

    return `${base}/${key}`;
  }

  private buildKey(contentType: ImageContentType, prefix?: string): string {
    const name = `${randomUUID()}.${IMAGE_CONTENT_TYPES[contentType]}`;
    const cleaned = prefix?.replace(/^\/+|\/+$/g, '');

    return cleaned ? `${cleaned}/${name}` : name;
  }
}
