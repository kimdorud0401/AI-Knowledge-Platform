import multer from 'multer';
import type {Request, RequestHandler} from 'express';
import {config} from './config.js';

export class UploadError extends Error {
  constructor(public code: string, message: string, public status: number) {super(message);}
}
let activeUploads = 0;

/** Bound both multipart accumulation and the time buffers are held by ingestion. */
export function createUpload() {
  const totals = new WeakMap<Request, number>();
  const storage: multer.StorageEngine = {
    _handleFile(req, file, callback) {
      const chunks: Buffer[] = []; let bytes = 0, finished = false;
      const done = (error?: Error) => {
        if (finished) return;
        finished = true; req.off('aborted', aborted);
        if (error) {chunks.length = 0; callback(error);}
        else callback(null, {buffer: Buffer.concat(chunks, bytes), size: bytes});
      };
      const aborted = () => done(new UploadError('UPLOAD_ABORTED', '파일 전송이 중단되었습니다. 다시 시도하세요.', 400));
      req.once('aborted', aborted);
      file.stream.on('data', (chunk: Buffer) => {
        if (finished) return;
        const total = (totals.get(req) || 0) + chunk.length;
        totals.set(req, total);
        if (total > config.maxUploadBatchBytes) {done(new UploadError('UPLOAD_BATCH_TOO_LARGE', '한 번에 전송하는 파일의 합계 용량을 초과했습니다. 파일을 나누어 업로드하세요.', 413)); return;}
        bytes += chunk.length; chunks.push(chunk);
      });
      file.stream.once('error', done);
      file.stream.once('end', () => done());
    },
    _removeFile(_req, file, callback) {delete (file as Partial<Express.Multer.File>).buffer; callback(null);},
  };
  const upload = multer({storage, limits: {fileSize: config.maxUploadBytes, files: 100, fields: 32, fieldSize: 64 * 1024, parts: 132}});
  const bounded = (parser: RequestHandler): RequestHandler => (req, res, next) => {
    if (!req.is('multipart/form-data')) {parser(req, res, next); return;}
    if (Number(req.headers['content-length']) > config.maxUploadBatchBytes + 1024 * 1024) {
      next(new UploadError('UPLOAD_BATCH_TOO_LARGE', '한 번에 전송하는 전체 용량을 초과했습니다. 파일을 나누어 업로드하세요.', 413)); return;
    }
    if (activeUploads >= config.maxConcurrentUploads) {
      res.setHeader('Retry-After', '5');
      next(new UploadError('UPLOAD_BUSY', '다른 업로드를 처리 중입니다. 잠시 후 다시 시도하세요.', 429)); return;
    }
    activeUploads++; totals.set(req, 0);
    let released = false;
    const release = () => {if (!released) {released = true; activeUploads--; totals.delete(req);}};
    const aborted = () => release();
    req.once('aborted', aborted);
    // A disconnected client must not free a slot while its parser/OCR still holds buffers.
    const end = res.end;
    res.end = function (this: typeof res, ...args: Parameters<typeof end>) {try {return end.apply(this, args);} finally {release();}} as typeof end;
    res.once('finish', release);
    parser(req, res, error => {
      req.off('aborted', aborted);
      if (req.aborted) {release(); return;}
      next(error);
    });
  };
  return {single: (field: string) => bounded(upload.single(field)), array: (field: string, count: number) => bounded(upload.array(field, count))};
}
