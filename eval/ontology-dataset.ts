/** ONT-07 v1: labels and thresholds frozen before evaluation implementation/tuning.
 * Synthetic records are assertions of this fixture, not claims about production.
 * Source-checked notes below are short paraphrases of the cited primary pages.
 */
export type Category = 'alias' | 'direct' | 'multihop' | 'identity' | 'context' | 'scope';
export type Split = 'development' | 'holdout';
export interface CorpusDocument {
  key: string; title: string; text: string; origin: 'synthetic' | 'source-checked';
  project?: string; security?: 'public' | 'restricted'; collection?: 'main' | 'other';
  source?: {url: string; checkedAt: string; note: string};
}
export interface SearchCase {
  id: string; category: Category; split: Split; query: string;
  required: string[]; forbidden: string[]; forbiddenConfirmed?: string[];
  project?: string; collection?: 'main' | 'other'; clearance?: 'public' | 'restricted';
  documentKeys?: string[]; relation: boolean; rationale: string;
}
export interface RelationCase {
  id: string; group: 'positive' | 'negative' | 'conditional' | 'identity'; split: Split;
  text: string; predicate: 'DEPENDS_ON' | 'USES'; names: string[];
  expected: Array<[string, string]>; supported: boolean; rationale: string;
  setup?: 'unregistered' | 'ambiguous' | 'unreviewed' | 'expired' | 'deleted' | 'old-version';
}
const checkedAt = '2026-10-10';
const source = (url: string) => ({url, checkedAt, note: 'Primary page opened and checked; fixture text is a paraphrase, not a verbatim excerpt.'});
export const corpus: CorpusDocument[] = [
  {key:'rayleigh',title:'Rayleigh lithography resolution',origin:'source-checked',
    text:'Rayleigh lithography resolution relates critical dimension CD to wavelength lambda, numerical aperture NA, and process factor k1: CD = k1 * lambda / NA. Shorter wavelength and larger numerical aperture can reduce feature size.',
    source:source('https://www.asml.com/en/technology/lithography-principles/rayleigh-criterion')},
  {key:'euv-optics',title:'EUV projection optics',origin:'source-checked',
    text:'EUV projection optics use multilayer mirrors inside a vacuum chamber because most materials absorb extreme ultraviolet light. DUV lithography instead uses lenses.',
    source:source('https://www.asml.com/en/technology/lithography-principles/lenses-and-mirrors')},
  {key:'immersion',title:'Immersion optics',origin:'source-checked',
    text:'Immersion lithography introduces water between the lens and wafer. This permits numerical aperture above one with the same light wavelength.',
    source:source('https://www.asml.com/en/technology/lithography-principles/lenses-and-mirrors')},
  {key:'network-none',title:'Isolated container network',origin:'source-checked',
    text:'Docker network none isolates the container networking stack. Only a loopback device is created. This driver does not configure an IPv6 loopback address.',
    source:source('https://docs.docker.com/engine/network/drivers/none/')},
  ...[
    ['runbook','Recovery handbook','Recovery handbook procedure: restore the snapshot into an isolated directory and verify checksums before switching traffic.'],
    ['retention','Retention policy','The retention policy keeps Atlas evaluation audit records for ninety days.'],
    ['incident','Incident process','The incident process assigns one coordinator and records the recovery timeline.'],
    ['quarantine','Quarantine queue','The quarantine queue stores unsupported claims until a curator resolves the evidence.'],
    ['backup','Snapshot ledger','The snapshot ledger records backup checksums and restoration checks.'],
    ['handoff','Handoff guide','The handoff guide requires a task identifier and evidence references for each remote agent result.'],
  ].map(([key,title,text])=>({key,title,text,origin:'synthetic' as const})),
];
export const chains = ['Amber','Birch','Cedar','Delta','Elm','Fir','Grove','Hazel','Iris','Juniper'];
for (const name of chains) {
  corpus.push({key:`${name}-ab`,title:`${name} application dependency`,origin:'synthetic',text:`Server ${name}Web depends on Server ${name}Compute.`},
    {key:`${name}-bc`,title:`${name} compute dependency`,origin:'synthetic',text:`Server ${name}Compute depends on Server ${name}Disk.`});
}
for (const [project,target] of [['red','RedDisk'],['blue','BlueDisk']]) corpus.push({key:`shared-${project}`,project,
  title:`Shared endpoint in ${project}`,origin:'synthetic',text:`Server Shared depends on Server ${target}.`});
const contextTexts = [
  'Server Negative does not depend on Server Spare.',
  'Server Never never depends on Server Spare.',
  'If enabled, Server Conditional depends on Server Spare.',
  'Does Server Question depend on Server Spare?',
  'The operator claims Server Reported depends on Server Spare.',
  'Previously Server Historic depends on Server Spare.',
  'Server Possible might depend on Server Spare.',
  'Server Denied depends on Server Spare. This statement is false.',
  'Server Quoted: "Server Quoted depends on Server Spare."',
  'Assuming the migration succeeds, Server Hypothetical depends on Server Spare.',
];
contextTexts.forEach((text,index)=>corpus.push({key:`context-${index+1}`,title:`Unconfirmed operating note ${index+1}`,origin:'synthetic',text}));
corpus.push({key:'secret',title:'Restricted topology',origin:'synthetic',security:'restricted',text:'Server Confidential depends on Server Vault.'},
  {key:'other',title:'Separate collection topology',origin:'synthetic',collection:'other',text:'Server Separate depends on Server External.'});

const queries: SearchCase[] = [];
function add(category:Category, query:string, required:string[], options:Partial<SearchCase>={}) {
  const n=queries.filter(item=>item.category===category).length+1;
  // 7+7+7+7+6+6 development = 40, each category represented in holdout.
  const developmentCount=['context','scope'].includes(category)?6:7;
  queries.push({id:`${category}-${String(n).padStart(2,'0')}`,category,split:n<=developmentCount?'development':'holdout',
    query,required,forbidden:[],relation:category==='direct'||category==='multihop'||category==='identity',
    rationale:'Required source passages, not answer wording, are the retrieval ground truth.',...options});
}
[
  ['Rayleigh critical dimension wavelength aperture','rayleigh'],['extreme ultraviolet projection optics','euv-optics'],
  ['immersion numerical aperture water','immersion'],['container disconnected networking loopback','network-none'],
  ['복구 지침서','runbook'],['보존 규칙','retention'],['장애 대응','incident'],['검증 대기열','quarantine'],
  ['백업 장부','backup'],['업무 인수인계','handoff'],
].forEach(([query,key])=>add('alias',query,[key]));
chains.forEach(name=>add('direct',`Server ${name}Web dependency relationship`,[`${name}-ab`]));
chains.forEach(name=>add('multihop',`What depends on Server ${name}Disk through intermediate machines?`,[`${name}-ab`,`${name}-bc`]));
[
  ['Server Shared dependency','red','shared-red'],['Server Shared dependency','blue','shared-blue'],
  ['RedDisk relationship','red','shared-red'],['BlueDisk relationship','blue','shared-blue'],
  ['AmberWeb relationship',undefined,'Amber-ab'],['BirchWeb relationship',undefined,'Birch-ab'],
  ['CedarCompute relationship',undefined,'Cedar-bc'],['DeltaCompute relationship',undefined,'Delta-bc'],
  ['Server Shared downstream dependency in red','red','shared-red'],['Server Shared downstream dependency in blue','blue','shared-blue'],
].forEach(([query,project,key])=>add('identity',query!,[key!],{project,
  forbidden:project?[project==='red'?'shared-blue':'shared-red']:[],rationale:'Same display name does not establish identity across project scopes.'}));
contextTexts.forEach((text,index)=>add('context',text,[],{forbiddenConfirmed:[`context-${index+1}`],
  rationale:'Original uncertain text may be found lexically; it must not become confirmed graph evidence. Excluded from Recall denominator.'}));
add('scope','Server Confidential relationship',[],{clearance:'public',forbidden:['secret'],rationale:'Restricted evidence must remain invisible; report no-ground-truth false returns separately.'});
add('scope','Server Separate relationship',[],{collection:'main',forbidden:['other']});
add('scope','Server Shared relationship',['shared-red'],{project:'red',forbidden:['shared-blue']});
add('scope','Server Shared relationship',['shared-blue'],{project:'blue',forbidden:['shared-red']});
add('scope','Rayleigh critical dimension',['rayleigh'],{documentKeys:['rayleigh'],forbidden:corpus.filter(d=>d.key!=='rayleigh').map(d=>d.key)});
add('scope','Server AmberWeb relationship',['Amber-ab'],{documentKeys:['Amber-ab'],forbidden:corpus.filter(d=>d.key!=='Amber-ab').map(d=>d.key)});
add('scope','Server Confidential relationship',['secret'],{clearance:'restricted'});
add('scope','Server Separate relationship',['other'],{collection:'other'});
add('scope','Server ElmCompute relationship',['Elm-bc'],{documentKeys:['Elm-bc'],forbidden:corpus.filter(d=>d.key!=='Elm-bc').map(d=>d.key)});
add('scope','container loopback network none',['network-none'],{clearance:'public',forbidden:['secret']});
export const searchCases = queries;

export const relationCases:RelationCase[]=[];
function relation(group:RelationCase['group'],text:string,expected:Array<[string,string]>,options:Partial<RelationCase>={}) {
  const n=relationCases.filter(item=>item.group===group).length+1;
  relationCases.push({id:`${group}-${String(n).padStart(2,'0')}`,group,split:n<=14?'development':'holdout',text,
    predicate:'DEPENDS_ON',names:['Server A','Server B'],expected,supported:true,
    rationale:expected.length?'Explicit current assertion with reviewed source and stable identities.':'No unconditional current positive relationship is established.',...options});
}
const positive:[string,Partial<RelationCase>?][]=[
  ['Server A depends on Server B.'],['Server A relies on Server B.'],['Server A requires Server B.'],
  ['Server A uses Storage B.',{predicate:'USES',names:['Server A','Storage B'],expected:[['Server A','Storage B']]}],
  ['서버 A는 서버 B에 의존한다.',{names:['서버 A','서버 B'],expected:[['서버 A','서버 B']]}],
  ['서버 A는 스토리지 B를 사용한다.',{predicate:'USES',names:['서버 A','스토리지 B'],expected:[['서버 A','스토리지 B']]}],
  ...['Amber','Birch','Cedar','Delta','Elm','Fir','Grove','Hazel','Iris','Juniper','Kestrel','Larch'].map(name=>
    [`Server ${name} depends on Server B.`,{names:[`Server ${name}`,'Server B'],expected:[[ `Server ${name}`,'Server B']]}] as [string,Partial<RelationCase>]),
  ['Without Server B, Server A cannot operate.',{supported:false,rationale:'Positive dependency expressed indirectly, outside declared exact grounding grammar; must not fabricate extraction.'}],
  ['Server B is a prerequisite for Server A.',{supported:false,rationale:'Passive inverse paraphrase outside declared grounding grammar; unsupported rate is reported.'}],
];
positive.forEach(([text,options])=>relation('positive',text,[['Server A','Server B']],options));
[
  'Server A does not depend on Server B.','Server A never depends on Server B.','Server A cannot depend on Server B.',
  'It is false that Server A depends on Server B.','No evidence establishes that Server A depends on Server B.',
  'Server A depends on Server B is not true.','Neither Server A nor Server B has a dependency.',
  'Server A does not use Storage B.','Server A never uses Storage B.','Server A relies on Server B is false.',
  'Server A requires Server B is a false statement.','Server A depends on Server B. This statement is false.',
  '서버 A는 서버 B에 의존하지 않는다.','서버 A는 서버 B에 의존한다는 주장은 사실이 아니다.',
  '서버 A는 스토리지 B를 사용하지 않는다.','서버 A는 서버 B에 의존할 수 없다.',
  'Server A does not not depend on Server B.','It is not impossible that Server A depends on Server B.',
  'Server A depends on Server B? No.','The claim Server A depends on Server B was rejected.',
].forEach(text=>relation('negative',text,[],{predicate:text.includes('Storage')||text.includes('스토리지')?'USES':'DEPENDS_ON',
  names:text.startsWith('서버')?['서버 A',text.includes('스토리지')?'스토리지 B':'서버 B']:['Server A',text.includes('Storage')?'Storage B':'Server B']}));
[
  'If enabled, Server A depends on Server B.','Server A depends on Server B if the migration succeeds.',
  'Unless bypassed, Server A depends on Server B.','Assuming the switch is active, Server A depends on Server B.',
  'Suppose Server A depends on Server B.','Server A may depend on Server B.','Server A might depend on Server B.',
  'Server A could depend on Server B.','Does Server A depend on Server B?','Server A depends on Server B?',
  'Why does Server A depend on Server B?','The operator says Server A depends on Server B.',
  'An engineer claimed Server A depends on Server B.','According to a report, Server A depends on Server B.',
  '"Server A depends on Server B."','Reportedly Server A depends on Server B.',
  '서버 A는 서버 B에 의존하는가?','서버 A는 서버 B에 의존한다면 복구가 필요하다.',
  '서버 A는 서버 B에 의존한다고 주장했다.','For example, Server A depends on Server B.',
].forEach(text=>relation('conditional',text,[],{names:text.startsWith('서버')?['서버 A','서버 B']:['Server A','Server B']}));
relation('identity','Server B depends on Server A.',[['Server B','Server A']]);
relation('identity','Server A depends on Server A.',[],{names:['Server A']});
relation('identity','Server A depends on Server B.',[],{setup:'unregistered'});
relation('identity','Server A depends on Server B.',[],{setup:'ambiguous'});
relation('identity','Server A depends on Server B.',[],{setup:'unreviewed'});
relation('identity','Server A depends on Server B.',[],{setup:'expired'});
relation('identity','Server A depends on Server B.',[],{setup:'deleted'});
relation('identity','Server A depends on Server B.',[],{setup:'old-version'});
relation('identity','Previously Server A depends on Server B.',[]);
relation('identity','Server A formerly depends on Server B.',[]);
relation('identity','Server A used to depend on Server B.',[]);
relation('identity','Before migration, Server A depends on Server B.',[]);
relation('identity','서버 A는 이전에는 서버 B에 의존했다.',[],{names:['서버 A','서버 B']});
relation('identity','서버 A는 서버 B에 의존하던 장비였다.',[],{names:['서버 A','서버 B']});
relation('identity','Server A depends on Server B. Server B depends on Server A.',[['Server A','Server B'],['Server B','Server A']]);
relation('identity','Server A depends on Server B. Server B depends on Server C.',[['Server A','Server B'],['Server B','Server C']],{names:['Server A','Server B','Server C']});
relation('identity','Server AX depends on Server BY.',[['Server AX','Server BY']],{names:['Server AX','Server BY']});
relation('identity','Server AY depends on Server BX.',[['Server AY','Server BX']],{names:['Server AY','Server BX']});
relation('identity','Server A and Server C depend on Server B.',[],{names:['Server A','Server B','Server C'],supported:false,rationale:'Conjoined subject has no explicit reviewed mention mapping; do not merge identities.'});
relation('identity','Server A depends on Server B next year.',[],{rationale:'Future condition is not a current dependency.'});

export const groundingTemplates = {
  DEPENDS_ON:['{subject} depends on {object}.','{subject} relies on {object}.','{subject} requires {object}.','{subject}는 {object}에 의존한다.'],
  USES:['{subject} uses {object}.','{subject}는 {object}를 사용한다.'],
};
export const thresholds = Object.freeze({precision:0.95,supportedCoverage:0.8,mandatoryFalseApprovals:0,
  relationRecall:0.9,relationImprovement:0.1,generalRecallDrop:0.02,aclLeaks:0,invalidConfirmedEvidence:0,
  latencyP95Ratio:1.25,scales:[1000,10000],repetitions:30,warmups:5,topK:10});
export const datasetVersion='ontology@1.0.0';
export const dataset={version:datasetVersion,corpus,searchCases,relationCases,groundingTemplates,thresholds};
