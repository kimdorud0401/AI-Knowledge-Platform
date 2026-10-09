/** Exact structural source proof, shared by the Agent and HTTP proposal contracts. */
export const entityRegistrationSchema = {
 type:'object',additionalProperties:false,
 required:['namespace','source_id','type','name','evidence_id','document_version','content_hash'],
 properties:{
  namespace:{type:'string',minLength:1,maxLength:150},source_id:{type:'string',minLength:1,maxLength:150},
  type:{type:'string',minLength:1,maxLength:150},name:{type:'string',minLength:1,maxLength:150},
  properties:{type:'object',additionalProperties:true},evidence_id:{type:'string',minLength:1,maxLength:150},
  document_version:{type:'integer',minimum:1},content_hash:{type:'string',pattern:'^[a-f0-9]{64}$'},
  mention_ids:{type:'array',maxItems:100,uniqueItems:true,items:{type:'string',minLength:1,maxLength:150}},
 },
};
export const entityProposalConstraint={
 if:{properties:{target_type:{const:'entity'}},required:['target_type']},
 then:{required:['entity'],properties:{claims:{maxItems:0}},not:{anyOf:['title','as_of','bundled_update','collection_id','project_id','statement','relation','grounding_rule_id','grounding_rule_revision'].map(key=>({required:[key]}))}},
 else:{not:{required:['entity']}},
};
