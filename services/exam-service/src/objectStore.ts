import "dotenv/config";
import { CreateBucketCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";

const host = process.env.MINIO_ENDPOINT ?? "127.0.0.1";
const endpoint = host.startsWith("http://") || host.startsWith("https://") ? host : `http://${host}:${process.env.MINIO_PORT ?? "9000"}`;
export const minioBucket = process.env.MINIO_BUCKET ?? "parikshahub";
export const s3 = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: process.env.MINIO_ACCESS_KEY ?? "pariksha", secretAccessKey: process.env.MINIO_SECRET_KEY ?? "pariksha-local-only" } });

export async function ensureBucket() {
  try { await s3.send(new HeadBucketCommand({ Bucket: minioBucket })); }
  catch { await s3.send(new CreateBucketCommand({ Bucket: minioBucket })); }
}
