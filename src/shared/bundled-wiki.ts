export interface BundledWikiContent { title:string; summary:string; markdown:string }
export const bundledWikiResolutionsSchema = {type:'object',maxProperties:1000,additionalProperties:false,patternProperties:{
  '^(title|summary|markdown)-[1-9][0-9]{0,5}$':{oneOf:[
    {type:'object',additionalProperties:false,required:['choice'],properties:{choice:{enum:['current','available']}}},
    {type:'object',additionalProperties:false,required:['choice','text'],properties:{choice:{const:'manual'},text:{type:'string',maxLength:1000000}}},
  ]},
}};
export const bundledWikiReferenceSchema = {type:'object',additionalProperties:false,required:['pack_key','entry_key','revision'],properties:{
  pack_key:{type:'string',pattern:'^[A-Za-z0-9_.-]{1,150}$'},entry_key:{type:'string',pattern:'^[A-Za-z0-9_.-]{1,150}$'},
  revision:{type:'string',pattern:'^[a-f0-9]{64}$'},resolutions:bundledWikiResolutionsSchema,
}};
export const bundledWikiProposalConstraint = {if:{required:['bundled_update']},then:{required:['target_id','base_revision'],properties:{target_type:{const:'wiki'}},not:{required:['title']}},else:{if:{properties:{target_type:{const:'entity'}},required:['target_type']},then:{required:['entity'],properties:{claims:{maxItems:0}}},else:{properties:{claims:{minItems:1}}}}};
/** Match the text shown by the existing Wiki editor, including section boundaries. */
export function wikiContent(page:{title:string;summary:string;body_json:string}):BundledWikiContent {
  const body=JSON.parse(page.body_json);
  if(!body||!Array.isArray(body.sections)||!body.sections.length||body.sections.some((item:unknown)=>typeof item!=='string'))throw new Error('WIKI_LAYOUT_UNSUPPORTED');
  return {title:page.title,summary:page.summary,markdown:body.sections.join('\n\n')};
}
/** Split only at existing paragraph boundaries. Joining the result is lossless. */
export function wikiSections(markdown:string):string[] {
  const sections:string[]=[];
  let rest=markdown;
  while(rest.length>20000){
    const cut=rest.lastIndexOf('\n\n',20000);
    if(cut<=0)throw new Error('WIKI_PARAGRAPH_TOO_LONG');
    sections.push(rest.slice(0,cut));rest=rest.slice(cut+2);
  }
  sections.push(rest);
  if(sections.length>100||sections.some(section=>!section.trim()))throw new Error('WIKI_LAYOUT_UNSUPPORTED');
  return sections;
}
