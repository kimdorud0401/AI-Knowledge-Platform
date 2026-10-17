// Ontology descriptions are data: never interpolate them as HTML.
const ontologyNodes = new Map(ONTOLOGY_DETAILS.nodes.map(node => [node.id, node]));
const edgeDetails = ONTOLOGY_DETAILS.links;
const isPackGraph = ONTOLOGY_DETAILS.graph?.source === 'knowledge_pack_connections';
const info = document.getElementById('info-content');
const labelsControl = document.createElement('label');
labelsControl.id = 'ontology-labels';
const labelsToggle = document.createElement('input');
labelsToggle.type = 'checkbox';
labelsToggle.checked = RAW_EDGES.length <= 80;
labelsControl.append(labelsToggle, document.createTextNode('모든 관계명 표시'));
document.getElementById('sidebar').prepend(labelsControl);

function ontologyText(tag, text) {
  const element = document.createElement(tag);
  element.textContent = String(text || '');
  info.append(element);
  return element;
}
function ontologyButton(text, action) {
  const button = ontologyText('button', text);
  button.type = 'button';
  button.addEventListener('click', action);
}
function labelEdges(nodeId, edgeId) {
  edgesDS.update(RAW_EDGES.map((edge, id) => ({ id,
    label: labelsToggle.checked || id === edgeId || nodeId && (edge.from === nodeId || edge.to === nodeId) ? edge.label : '' })));
}
if (isPackGraph) edgesDS.update(edgeDetails.map((edge, id) => ({ id, arrows: edge.directed === false ? '' : 'to', dashes: edge.directed === false })));
const relationArrow = edge => edge.directed === false ? '—' : '→';
function showOntologyRelation(id) {
  const edge = edgeDetails[id];
  if (!edge) return;
  info.replaceChildren();
  ontologyText('h4', edge.relation);
  ontologyText('code', edge.relation_type || edge.relation);
  ontologyText('p', `${ontologyNodes.get(edge.source)?.label || edge.source} ${relationArrow(edge)} ${ontologyNodes.get(edge.target)?.label || edge.target}`);
  ontologyText('p', edge.description || '등록된 설명이 없습니다.');
  if (edge.inverse_label) ontologyText('p', `반대 방향에서 읽기: ${edge.inverse_label}`);
  if (edge.allow_self === false) ontologyText('p', '동일 개체의 자기 연결은 허용하지 않습니다.');
  if (isPackGraph) {
    ontologyText('h4', `연결 근거 예시 (${edge.examples?.length || 0}건)`);
    for (const example of edge.examples || []) ontologyText('p', `${example.label}: ${example.source_document_title} ${relationArrow(edge)} ${example.target_document_title}`);
    ontologyText('p', '근거 문서는 그래프 아래의 지식팩 연결 목록에서 열 수 있습니다.');
  } else ontologyText('p', '허용되는 관계의 정의입니다. 실제 사실 연결은 원문 근거와 검증 결과에서 확인하세요.');
  ontologyButton(isPackGraph ? '첫 지식팩 보기' : '출발 종류 보기', () => focusNode(edge.source));
  ontologyButton(isPackGraph ? '연결된 지식팩 보기' : '대상 종류 보기', () => focusNode(edge.target));
  labelEdges(undefined, id);
}
showInfo = function (nodeId) {
  const node = ontologyNodes.get(nodeId);
  if (!node) return;
  info.replaceChildren();
  ontologyText('h4', node.label || node.id);
  ontologyText('code', node.id);
  ontologyText('p', node.description || '등록된 설명이 없습니다.');
  if (isPackGraph) ontologyText('p', `읽을 수 있는 문서 ${node.document_count}개 · v${node.version}`);
  ontologyText('h4', '관계와 방향');
  let count = 0;
  edgeDetails.forEach((edge, id) => {
    if (!edge || edge.source !== nodeId && edge.target !== nodeId) return;
    count++;
    const source = ontologyNodes.get(edge.source)?.label || edge.source;
    const target = ontologyNodes.get(edge.target)?.label || edge.target;
    ontologyButton(`${source} ${relationArrow(edge)} ${edge.relation} ${relationArrow(edge)} ${target}`, () => { network.selectEdges([id]); showOntologyRelation(id); });
  });
  if (!count) ontologyText('p', isPackGraph ? '현재 접근 가능한 근거로 연결된 지식팩이 없습니다.' : '연결된 관계 정의가 없습니다.');
  if (node.properties?.length) {
    ontologyText('h4', '속성');
    node.properties.forEach(property => ontologyText('p', `${property.label} (${property.value_type || '형식 미지정'}) · ${property.description || property.name}`));
  }
  labelEdges(nodeId);
};
labelsToggle.addEventListener('change', () => labelEdges(network.getSelectedNodes()[0], network.getSelectedEdges()[0]));
network.on('click', event => { if (!event.nodes.length && event.edges.length) showOntologyRelation(event.edges[0]); });
labelEdges();
