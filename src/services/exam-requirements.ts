import { z } from 'zod';
import { many, one, withTx, type Db, type Tx } from '../db/pool.js';
import { AppError, audit } from './core.js';

export const examSlug = z.string().max(100).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const upload = z.object({
  w: z.number().int().min(1).max(4000),
  h: z.number().int().min(1).max(4000),
  minKB: z.number().min(0).max(10240),
  maxKB: z.number().min(1).max(10240),
  dpi: z.number().int().min(0).max(65535),
}).refine((item) => item.minKB <= item.maxKB, 'Minimum size must not exceed maximum size');
const date = z.iso.date().refine((value) => value >= "1900-01-01").nullable();
export const examDetails = z.object({
  exam_name: z.string().trim().min(2).max(150),
  organisation: z.string().trim().min(2).max(150),
  source_url: z.url().max(2048).refine((url) => {
    const parsed = URL.parse(url);
    return parsed?.protocol === 'https:' && !parsed.username && !parsed.password;
  }, 'Use the HTTPS URL of the official notice'),
  notice_date: date,
  opens_on: date,
  closes_on: date,
  photo: upload,
  signature: upload,
}).refine((item) => !item.opens_on || !item.closes_on || item.opens_on <= item.closes_on, 'Closing date must be on or after opening date');
type Details = z.infer<typeof examDetails>;
const projection = `e.slug, v.version, v.exam_name, v.organisation, v.source_url,
  to_char(v.notice_date,'YYYY-MM-DD') AS notice_date,
  to_char(v.opens_on,'YYYY-MM-DD') AS opens_on,
  to_char(v.closes_on,'YYYY-MM-DD') AS closes_on,
  v.photo, v.signature, v.verified_at`;

async function addVersion(tx: Tx, actor: string, slug: string, version: number, d: Details) {
  await tx.query(`INSERT INTO exam_requirement_versions
    (slug,version,exam_name,organisation,source_url,notice_date,opens_on,closes_on,photo,signature,submitted_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
  [slug,version,d.exam_name,d.organisation,d.source_url,d.notice_date,d.opens_on,d.closes_on,d.photo,d.signature,actor]);
}

async function lockExam(tx: Tx, slug: string) {
  const exam = await one<{ working_version: number; published_version: number | null }>(tx,
    'SELECT working_version,published_version FROM exam_requirements WHERE slug=$1 FOR UPDATE', [slug]);
  if (!exam) throw new AppError(404, 'exam_not_found', 'Exam requirement not found');
  return exam;
}

export function adminExams(db: Db, page: number) {
  return many(db, `SELECT ${projection}, e.published_version, v.submitted_by, v.verified_by, v.submitted_at
    FROM exam_requirements e JOIN exam_requirement_versions v ON (v.slug,v.version)=(e.slug,e.working_version)
    ORDER BY v.submitted_at DESC,e.slug LIMIT 50 OFFSET $1`, [(page - 1) * 50]);
}

export function publicExam(db: Db, slug: string) {
  return one(db, `SELECT ${projection} FROM exam_requirements e JOIN exam_requirement_versions v
    ON (v.slug,v.version)=(e.slug,e.published_version)
    WHERE e.slug=$1 AND v.verified_at IS NOT NULL`, [slug]);
}

export function publicExams(db: Db) {
  return many(db, `SELECT e.slug, v.exam_name, v.organisation, v.verified_at
    FROM exam_requirements e JOIN exam_requirement_versions v ON (v.slug,v.version)=(e.slug,e.published_version)
    WHERE v.verified_at IS NOT NULL ORDER BY e.slug`);
}

export async function createExam(db: Db, actor: string, slug: string, details: Details) {
  return withTx(db, async (tx) => {
    const created = await one(tx, 'INSERT INTO exam_requirements(slug) VALUES ($1) ON CONFLICT DO NOTHING RETURNING slug', [slug]);
    if (!created) throw new AppError(409, 'exam_slug_exists', 'An exam already uses that slug');
    await addVersion(tx, actor, slug, 1, details);
    await audit(tx, actor, 'exam.create', 'exam_requirement', slug, { version: 1 });
    return { slug, version: 1 };
  });
}

export async function reviseExam(db: Db, actor: string, slug: string, expected: number, details: Details) {
  return withTx(db, async (tx) => {
    const exam = await lockExam(tx, slug);
    if (exam.working_version !== expected) throw new AppError(409, 'stale_exam_version', 'Reload the exam before making changes');
    const version = expected + 1;
    await addVersion(tx, actor, slug, version, details);
    await tx.query('UPDATE exam_requirements SET working_version=$2 WHERE slug=$1', [slug, version]);
    await audit(tx, actor, 'exam.revise', 'exam_requirement', slug, { version });
    return { slug, version };
  });
}

export async function verifyExam(db: Db, actor: string, slug: string, version: number) {
  return withTx(db, async (tx) => {
    const exam = await lockExam(tx, slug);
    if (exam.working_version !== version) throw new AppError(409, 'stale_exam_version', 'Open the latest draft to verify it');
    const draft = await one<{ submitted_by: string; verified_at: Date | null }>(tx,
      'SELECT submitted_by,verified_at FROM exam_requirement_versions WHERE slug=$1 AND version=$2', [slug, version]);
    if (!draft || draft.verified_at) throw new AppError(409, 'exam_already_verified', 'Create a new revision before verifying again');
    if (draft.submitted_by === actor) throw new AppError(403, 'exam_self_verification', 'Another staff member must verify the official requirements');
    await tx.query('UPDATE exam_requirement_versions SET verified_by=$3,verified_at=now() WHERE slug=$1 AND version=$2', [slug, version, actor]);
    await tx.query('UPDATE exam_requirements SET published_version=$2 WHERE slug=$1', [slug, version]);
    await audit(tx, actor, 'exam.verify', 'exam_requirement', slug, { version });
    return { slug, version };
  });
}

export async function withdrawExam(db: Db, actor: string, slug: string) {
  return withTx(db, async (tx) => {
    const exam = await lockExam(tx, slug);
    if (exam.published_version !== null) {
      await tx.query('UPDATE exam_requirements SET published_version=NULL WHERE slug=$1', [slug]);
      await audit(tx, actor, 'exam.withdraw', 'exam_requirement', slug, { version: exam.published_version });
    }
    return { ok: true };
  });
}
