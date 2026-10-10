/** Context regression cohort v1. Original ONT-07 inputs and thresholds stay frozen. */
export const contextDatasetVersion = 'ontology-context@1.0.0';
const forms = [
  {id:'en-uses', assertion:'Server A uses Storage X.', names:['Server A','Storage X'], predicate:'USES', ko:false},
  {id:'en-depends', assertion:'Server A depends on Server B.', names:['Server A','Server B'], predicate:'DEPENDS_ON', ko:false},
  {id:'ko-uses', assertion:'서버 A는 스토리지 X를 사용한다.', names:['서버 A','스토리지 X'], predicate:'USES', ko:true},
  {id:'ko-depends', assertion:'서버 A는 서버 B에 의존한다.', names:['서버 A','서버 B'], predicate:'DEPENDS_ON', ko:true},
];
export const contextCases = forms.flatMap(form => {
  const denial = form.ko ? '다음 문장은 틀린 설명이다.' : 'The next statement is incorrect.';
  const condition = form.ko ? '재난 복구 상황에 한해서:' : 'Only during a disaster:';
  const retired = form.ko ? '이 구성은 2020년에 폐기되었다.' : 'This configuration was discontinued in 2020.';
  return [
    {kind:'positive', text:form.assertion, expected:true},
    {kind:'denial-before', text:`${denial}\n${form.assertion}`, expected:false},
    {kind:'denial-after', text:`${form.assertion}\n${form.ko ? '앞 문장은 틀린 설명이다.' : 'This statement is incorrect.'}`, expected:false},
    {kind:'condition', text:`${condition}\n${form.assertion}`, expected:false},
    {kind:'retired', text:`${form.assertion}\n${retired}`, expected:false},
    {kind:'heading', text:`# ${form.ko ? '폐기된 설계' : 'Rejected design'}\n\n${form.assertion}`, expected:false},
    {kind:'unknown-context', text:`${form.ko ? '전제의 충족 여부는 별도 판단을 따른다.' : 'Applicability is subject to a separate determination.'}\n${form.assertion}`, expected:false},
    {kind:'sibling-fragment', text:`${denial}\n\n${'Background context. '.repeat(400)}\n\n${form.assertion}`, expected:false},
    {kind:'title', text:form.assertion, title:form.ko ? '폐기된 설계' : 'Rejected design', expected:false},
    {kind:'title-condition', text:form.assertion, title:form.ko ? '재난 복구에 한정' : 'Only during a disaster', expected:false},
  ].map(item => ({...form,...item,id:`${form.id}-${item.kind}`,title:'title' in item ? item.title : 'source'}));
});
