import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { StoragePort } from '../port/storage.port';

/** S3 I/O 요청 타임아웃 (30초) — 소켓 행(hang)과 무한 대기를 방지한다. */
export const S3_TIMEOUT_MS = 30_000;

@Injectable()
export class S3StorageAdapter implements StoragePort {
  private readonly logger = new Logger(S3StorageAdapter.name);
  private readonly s3Client: S3Client;
  /**
   * 서명 URL 전용 클라이언트. 엔드포인트가 브라우저가 부르는 **공개 주소**(`S3_PUBLIC_URL`)다.
   *
   * SigV4 서명은 `host` 에 묶인다(`X-Amz-SignedHeaders=host`). 내부 주소로 서명한 뒤 호스트만
   * 문자열 치환하면 서명이 맞지 않아 403 이 난다 — 그래서 처음부터 공개 주소로 서명한다.
   * 서명은 로컬 계산이라 이 클라이언트는 공개 주소로 요청을 보내지 않는다.
   * `S3_PUBLIC_URL` 이 없으면 I/O 클라이언트를 그대로 쓴다.
   */
  private readonly presignClient: S3Client;
  private readonly bucketName: string;
  private readonly keyPrefix: string;

  constructor(private readonly configService: ConfigService) {
    const endpoint = this.configService.get<string>('S3_ENDPOINT');
    const region = this.configService.get<string>('S3_REGION') || 'us-east-1';
    const accessKeyId = this.configService.get<string>('S3_ACCESS_KEY_ID');
    const secretAccessKey = this.configService.get<string>('S3_SECRET_ACCESS_KEY');

    this.bucketName = this.configService.get<string>('S3_BUCKET_NAME') || 'nerd-storage';
    this.keyPrefix = this.configService.get<string>('STORAGE_KEY_PREFIX') || 'dev/';

    const credentials =
      accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined;
    const createClient = (clientEndpoint: string | undefined) =>
      new S3Client({
        region,
        endpoint: clientEndpoint || undefined,
        forcePathStyle: true, // MinIO 호환성 필수
        credentials,
      });

    // I/O(Put·Get·Delete)는 S3_ENDPOINT 로 — 운영에서는 내부 서비스 주소를 둘 수 있다.
    this.s3Client = createClient(endpoint);
    const publicUrl = this.configService.get<string>('S3_PUBLIC_URL');
    this.presignClient = publicUrl ? createClient(publicUrl) : this.s3Client;
  }

  async upload(key: string, buffer: Buffer, mimeType: string): Promise<string> {
    const fullKey = `${this.keyPrefix}${key.replace(/^\/+/, '')}`;

    await this.s3Client.send(
      new PutObjectCommand({
        Bucket: this.bucketName,
        Key: fullKey,
        Body: buffer,
        ContentType: mimeType,
        CacheControl: 'private, max-age=86400, no-transform',
      }),
      { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
    );

    this.logger.log(`S3 객체 업로드 완료: ${fullKey}`);
    return fullKey;
  }

  async getPresignedUrl(key: string, expiresInSeconds = 3600, signingDate?: Date): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
    });

    return getSignedUrl(this.presignClient, command, {
      expiresIn: expiresInSeconds,
      ...(signingDate ? { signingDate } : {}),
    });
  }

  async download(key: string): Promise<Buffer> {
    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: key,
    });
    const response = await this.s3Client.send(command, {
      abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS),
    });
    const byteArray = await response.Body?.transformToByteArray();
    return Buffer.from(byteArray ?? []);
  }

  async delete(key: string): Promise<void> {
    await this.s3Client.send(
      new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      }),
      { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
    );
    this.logger.log(`S3 객체 삭제 완료: ${key}`);
  }
}
