import { useRef, useState } from 'react';
import { ErrorNotice } from './ui';
import { useWorkflowMutation } from './workflow-form';
import type { Json } from '../types';

export function WorkflowFailureDecision({runId,failure,disabled=false,onDecided}:{runId:string;failure:Json;disabled?:boolean;onDecided:()=>void}) {
  const [reason,setReason]=useState(''),[action,setAction]=useState('continue'),[received,setReceived]=useState(false);
  const keys=useRef(new Map<string,string>()),mutation=useWorkflowMutation();
  return <section className="wf-readiness" aria-label={`${failure.step_id} 실패 처리`}>
    <h3>{failure.title || failure.step_id} · 실패 후 진행 판단</h3><p>{failure.output?.report?.summary ? `Agent 보고: ${failure.output.report.summary}` : failure.error}</p>
    <p>실패한 분석 결과 없이 후속 단계를 진행할지 선택하세요. 실패 기록은 유지되며, 지식 변경은 별도로 사실 검증을 거칩니다.</p>
    {received?<p role="status">판단을 저장했습니다. 실행 상태를 갱신합니다.</p>:<form onSubmit={async event=>{
      event.preventDefault();if(!reason.trim()){mutation.setError('판단 사유를 입력하세요.');return;}
      const fingerprint=JSON.stringify([failure.failure_id,action,reason.trim()]);
      if(!keys.current.has(fingerprint))keys.current.set(fingerprint,crypto.randomUUID());
      const receipt=await mutation.send(`/api/v1/workflow-runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(failure.step_id)}/failure-decision`,
        {failure_id:failure.failure_id,action,reason:reason.trim(),request_key:keys.current.get(fingerprint)!});
      if(receipt){setReceived(true);onDecided();}
    }}>
      <label>처리 방법<select aria-label={`${failure.step_id} 실패 처리 방법`} value={action} disabled={disabled||mutation.busy} onChange={event=>setAction(event.target.value)}>
        <option value="continue">실패를 기록하고 계속 진행</option><option value="stop">전체 실행 중단</option>
      </select></label>
      {action==='stop'&&<p>후속 작업을 취소합니다. 이미 완료된 외부 변경은 자동으로 되돌리지 않습니다.</p>}
      <label>판단 사유<textarea aria-label={`${failure.step_id} 판단 사유`} value={reason} required maxLength={2000} rows={3} disabled={disabled||mutation.busy} onChange={event=>setReason(event.target.value)}/></label>
      <button className="primary-button" disabled={disabled||mutation.busy||!reason.trim()}>{mutation.busy?'저장 중…':'판단 제출'}</button>
    </form>}
    {mutation.error&&<ErrorNotice message={mutation.error}/>}
  </section>;
}
