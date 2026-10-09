import type { Express } from 'express';
import { context } from '../http/context.js';
import { listBundledEntries,listBundledPacks,readBundledEntry,BundledPackReviewError } from '../bundled-pack-review.js';
import { operateBundledEntry, resolveBundledManager } from '../bundled-pack-operations.js';
import { previewBundledSourceMerge } from '../bundled-source-merge.js';
import { previewBundledWikiMerge } from '../bundled-wiki-merge.js';
import { createBundledBatch, listBundledBatches, previewBundledBatch, readBundledBatch, runBundledBatch } from '../bundled-pack-batches.js';

export function registerBundledPackRoutes(app: Express): void {
  app.post('/api/v1/bundled-packs/:key/entries/:entryKey/wiki-merge/preview',(req,res,next)=>{
    try {
      if(Object.keys(req.query).length)throw new BundledPackReviewError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      const {principal,scope}=context(res);
      res.json(previewBundledWikiMerge(principal,scope,String(req.params.key),String(req.params.entryKey),req.body));
    }catch(error){next(error);}
  });
  app.get('/api/v1/bundled-packs/:key/entries/:entryKey/merge',(req,res,next)=>{
    try {
      if(Object.keys(req.query).length)throw new BundledPackReviewError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      const {principal,scope}=resolveBundledManager(context(res).principal);
      res.json(previewBundledSourceMerge(principal,scope,String(req.params.key),String(req.params.entryKey)));
    }catch(error){next(error);}
  });
  app.post('/api/v1/bundled-packs/:key/batches/preview',(req,res,next)=>{
    try { res.json(previewBundledBatch(context(res).principal,String(req.params.key),req.body)); } catch(error) { next(error); }
  });
  app.post('/api/v1/bundled-packs/:key/batches',(req,res,next)=>{
    try { res.status(201).json(createBundledBatch(context(res).principal,String(req.params.key),req.body)); } catch(error) { next(error); }
  });
  app.get('/api/v1/bundled-packs/:key/batches',(req,res,next)=>{
    try {
      if(Object.keys(req.query).length)throw new BundledPackReviewError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      res.json(listBundledBatches(context(res).principal,String(req.params.key)));
    } catch(error) { next(error); }
  });
  app.get('/api/v1/bundled-packs/:key/batches/:id',(req,res,next)=>{
    try { res.json(readBundledBatch(context(res).principal,String(req.params.key),String(req.params.id))); } catch(error) { next(error); }
  });
  app.post('/api/v1/bundled-packs/:key/batches/:id/run',async(req,res,next)=>{
    try { res.json(await runBundledBatch(context(res).principal,String(req.params.key),String(req.params.id),req.body)); } catch(error) { next(error); }
  });
  app.post('/api/v1/bundled-packs/:key/entries/:entryKey/operations',async(req,res,next)=>{
    try {const {principal}=context(res);res.json(await operateBundledEntry(principal,String(req.params.key),String(req.params.entryKey),req.body));}catch(error){next(error);}
  });
  app.get('/api/v1/bundled-packs',(req,res,next)=>{
    try {
      if (Object.keys(req.query).length) throw new BundledPackReviewError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      const {principal,scope}=context(res); res.json(listBundledPacks(principal,scope));
    } catch(error) { next(error); }
  });
  app.get('/api/v1/bundled-packs/:key/entries',(req,res,next)=>{
    try {
      if (Object.values(req.query).some(value=>typeof value!=='string')) throw new BundledPackReviewError('INVALID_ARGUMENT','조회 조건을 확인하세요.');
      const {principal,scope}=context(res); res.json(listBundledEntries(principal,scope,String(req.params.key),req.query));
    } catch(error) { next(error); }
  });
  app.get('/api/v1/bundled-packs/:key/entries/:entryKey',(req,res,next)=>{
    try { const {principal,scope}=context(res); res.json(readBundledEntry(principal,scope,String(req.params.key),String(req.params.entryKey))); } catch(error) { next(error); }
  });
}
