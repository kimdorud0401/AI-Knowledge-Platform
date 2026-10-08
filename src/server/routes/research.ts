import type { Express } from 'express';
import { context } from '../http/context.js';
import { addResearchItem, createResearchSpace, getResearchSpace, listResearchItems, listResearchSpaces, updateResearchItem, updateResearchSpace, ResearchError } from '../research.js';

export function registerResearchRoutes(app: Express): void {
  app.get('/api/v1/research-spaces', (req,res,next) => {
    try {
      if (Object.values(req.query).some((value) => typeof value !== 'string')) throw new ResearchError('INVALID_ARGUMENT','연구 공간 조회 조건을 확인하세요.');
      res.json(listResearchSpaces(context(res).scope,req.query));
    } catch (error) { next(error); }
  });
  app.post('/api/v1/research-spaces', (req,res,next) => {
    try { res.status(201).json(createResearchSpace(context(res).scope,req.body)); } catch (error) { next(error); }
  });
  app.get('/api/v1/research-spaces/:id', (req,res,next) => {
    try { res.json(getResearchSpace(context(res).scope,String(req.params.id))); } catch (error) { next(error); }
  });
  app.patch('/api/v1/research-spaces/:id', (req,res,next) => {
    try { res.json(updateResearchSpace(context(res).scope,String(req.params.id),req.body)); } catch (error) { next(error); }
  });
  app.get('/api/v1/research-spaces/:id/items', (req,res,next) => {
    try {
      if (Object.values(req.query).some((value) => typeof value !== 'string')) throw new ResearchError('INVALID_ARGUMENT','연구 항목 조회 조건을 확인하세요.');
      const { principal,scope } = context(res); res.json(listResearchItems(principal,scope,String(req.params.id),req.query));
    } catch (error) { next(error); }
  });
  app.post('/api/v1/research-spaces/:id/items', (req,res,next) => {
    try { const { principal,scope } = context(res); res.status(201).json(addResearchItem(principal,scope,String(req.params.id),req.body)); } catch (error) { next(error); }
  });
  app.patch('/api/v1/research-spaces/:id/items/:itemId', (req,res,next) => {
    try { const { principal,scope } = context(res); res.json(updateResearchItem(principal,scope,String(req.params.id),String(req.params.itemId),req.body)); } catch (error) { next(error); }
  });
}
