'use client';
import type {ResearchCandidate} from '@/lib/research';
export default function CompanyAssessment({candidate,productName,pic=false}:{candidate:ResearchCandidate;productName:string;pic?:boolean}){
 const reasons=candidate.fit_reasons||[];
 const context=[candidate.industry,candidate.location].filter(Boolean).join(' · ');
 return <div className="company-assessment">
  {!pic&&candidate.profile_quote&&<p>{candidate.profile_quote}</p>}
  {!pic&&context&&<p className="muted">{context}</p>}
  {reasons.length>0&&<>
   <h4>{pic?'Relevansi peran terhadap ':'Potensi kecocokan dengan '}{productName}</h4>
   {reasons.map((reason,i)=><details key={i}>
    <summary>{reason.reason}</summary>
    <p><b>{pic?'Bukti peran':'Bukti perusahaan'}:</b> {reason.company_quote}</p>
    <p><b>Konteks produk:</b> {reason.product_quote}</p>
   </details>)}
  </>}
 </div>;
}
