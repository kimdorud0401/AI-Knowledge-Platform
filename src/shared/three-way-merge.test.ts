import { expect, it } from 'vitest';
import { threeWayMerge, resolveTextMerge } from './three-way-merge.js';

it('preserves non-overlapping edits, exact newlines, deletions and identical edits',()=>{
  const base='제목\r\n첫째\r\n둘째\r\n셋째',current='제목\r\n사용자 첫째\r\n둘째\r\n셋째',available='제목\r\n첫째\r\n둘째\r\n새 셋째';
  expect(threeWayMerge(base,current,available).merged).toBe('제목\r\n사용자 첫째\r\n둘째\r\n새 셋째');
  expect(threeWayMerge(base,current,current).merged).toBe(current);
  expect(threeWayMerge('a\nb\nc\nd\n','a\nc\nd\n','a\nb\nc\nD\n').merged).toBe('a\nc\nD\n');
  expect(threeWayMerge('', 'new\n', '').merged).toBe('new\n');
  expect(threeWayMerge('old\n', '', 'old\n').merged).toBe('');
  expect(threeWayMerge('a\nb\n','A\nb\n','a\nB\n').merged).toBe('A\nB\n');
});

it('requires an explicit choice for divergent insertions, deletions and touching edit boundaries',()=>{
  for(const [base,current,available] of [['a\nb\n','a\nx\nb\n','a\ny\nb\n'],['a\nb\nc\n','a\nc\n','a\nB\nc\n'],['a\nb\n','a\nx\nb\n','a\nB\n']]) {
    const merge=threeWayMerge(base,current,available,'body'),chunk=merge.chunks.find(value=>value.kind==='conflict')!;
    expect(merge.conflicts).toBe(1);expect(merge.merged).toBeNull();expect(resolveTextMerge(merge,{})).toBeUndefined();
    expect(resolveTextMerge(merge,{[chunk.id!]:{choice:'current'}})).toBe(current);
    expect(resolveTextMerge(merge,{[chunk.id!]:{choice:'available'}})).toBe(available);
    expect(resolveTextMerge(merge,{[chunk.id!]:{choice:'manual',text:''}})).toBe(merge.chunks.filter(value=>value.kind!=='conflict').map(value=>value.value).join(''));
  }
});

it('resolves every overlapping edit chain as a whole and retains independent changes around it',()=>{
  const base='head\na\nb\nc\nd\ntail\n',current='HEAD\na\nlocal\nd\ntail\n',available='head\nnew\nc\nD\ntail\n';
  const plan=threeWayMerge(base,current,available,'body');
  expect(plan.conflicts).toBe(1);
  const conflict=plan.chunks.find(chunk=>chunk.kind==='conflict')!;
  expect(conflict.base).toBe('a\nb\nc\n');
  expect(resolveTextMerge(plan,{[conflict.id!]:{choice:'manual',text:'combined\n'}})).toBe('HEAD\ncombined\nD\ntail\n');
});

it('uses a bounded coarse conflict when the line comparison budget is exceeded',()=>{
  const base=Array.from({length:2200},(_,index)=>`base ${index}\n`).join('');
  const current=base.replace('base 0\n','local\n').replace('base 2199\n','local end\n');
  const available=base.replace('base 0\n','upstream\n').replace('base 2199\n','upstream end\n');
  const plan=threeWayMerge(base,current,available);
  expect(plan.coarse).toBe(true);expect(plan.conflicts).toBe(1);
  expect(resolveTextMerge(plan,{'text-1':{choice:'current'}})).toBe(current);
});

it('preserves disjoint edits throughout a deterministic set of documents with repeated blank lines',()=>{
  for(let index=0;index<100;index++) {
    const base=Array.from({length:16},(_,line)=>line%4===0?'\n':`line ${line}\n`);
    const current=[...base],available=[...base],expected=[...base];
    current[1]=expected[1]=`local ${index}\n`;current[5]=expected[5]='';
    available[10]=expected[10]=`new ${index}\n`;available[14]=expected[14]='';
    expect(threeWayMerge(base.join(''),current.join(''),available.join('')).merged).toBe(expected.join(''));
  }
});
