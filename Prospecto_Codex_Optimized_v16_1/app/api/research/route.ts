import {NextRequest,NextResponse} from 'next/server';
import {z} from 'zod';
import {supabase} from '@/lib/supabase';
import {readBody,sameOrigin} from '@/lib/request';
import {adminDb} from '@/lib/admin';
import {uuid} from '@/lib/domain';
import {companySourceLimit,distinctCompanyRows,normalizeEvidence,publicEvidenceUrl,researchError,type WebEvidence} from '@/lib/research';
import {linkedinSearchQuery,matchedLinkedinProfiles} from '@/lib/linkedin-search';
import {researchQuery,excludedCandidate,publicPicQuery} from '@/lib/research-candidates';
import {extractResearchCandidates,planCompanySearch} from '@/lib/research-provider';
import {productResearchFacts} from '@/lib/product-research';
import {AIProviderError} from '@/lib/leo-contract';
export const maxDuration=180;
export async function POST(req:NextRequest){
 if(!sameOrigin(req))return NextResponse.json({error:'Origin tidak valid'},{status:403});
 const profileInput=z.union([
  z.object({pic_id:uuid}),
  z.object({run_id:uuid,name:z.string().trim().min(2).max(160),source_url:z.string().max(2000)}),
 ]);
 const input=z.object({workspace_id:uuid,product_id:uuid,kind:z.enum(['company','pic']),company_id:uuid.optional(),scope:z.enum(['company','public']).default('company'),query:z.string().trim().max(300).default(''),linkedin:profileInput.optional()});
 try{
  const v=input.parse(JSON.parse(new TextDecoder().decode(await readBody(req,6000))));const db=await supabase();const{data:{user}}=await db.auth.getUser();if(!user)return NextResponse.json({error:'Silakan masuk kembali'},{status:401});
  const{data:product}=await db.from('products').select('id,industry,buyer_roles').eq('workspace_id',v.workspace_id).eq('id',v.product_id).single();if(!product)return NextResponse.json({error:'Produk tidak diizinkan'},{status:403});
  if(v.linkedin&&v.kind!=='pic')return NextResponse.json({error:'Pilih kandidat PIC untuk mencari profil LinkedIn.'},{status:400});
  const icp=v.linkedin?null:(await db.from('icp_profiles').select('industry,location,buyer_roles,employee_min,employee_max,exclusions').eq('workspace_id',v.workspace_id).eq('product_id',v.product_id).maybeSingle()).data;
  const {facts}=v.linkedin?{facts:[]}:await productResearchFacts(db,v.workspace_id,v.product_id);
  if(v.kind==='company'&&!v.query&&!facts.some(f=>f.id!=='product.name'))return NextResponse.json({error:'Lengkapi manfaat/target produk atau isi kata kunci calon pembeli terlebih dahulu.'},{status:400});
  let company:{name:string;domain:string}|undefined;
  if(v.kind==='pic'){
   const{data:found}=await db.from('companies').select('name,domain').eq('workspace_id',v.workspace_id).eq('id',v.company_id||'').single();if(!found)return NextResponse.json({error:'Pilih perusahaan yang diizinkan'},{status:403});company=found;
  }
  let query=researchQuery(v.kind,v.query,product,icp,company?.domain);
  if(company&&v.scope==='public')query=publicPicQuery(company.name,v.query,icp?.buyer_roles||product.buyer_roles||'');
  let profileName:string|undefined;
  if(v.linkedin&&company){
   if('pic_id' in v.linkedin){
    const {data}=await db.from('pic_candidates').select('name').eq('workspace_id',v.workspace_id).eq('company_id',v.company_id!).eq('id',v.linkedin.pic_id).neq('verification','rejected').maybeSingle();
    profileName=data?.name;
   }else{
    const target=v.linkedin;
    const {data}=await db.from('research_runs').select('results').eq('workspace_id',v.workspace_id).eq('product_id',v.product_id).eq('id',target.run_id).eq('kind','pic').eq('status','completed').maybeSingle();
    profileName=(data?.results as WebEvidence[]|undefined)?.flatMap(row=>row.candidates||[]).find(candidate=>candidate.kind==='pic'&&candidate.domain===company.domain&&candidate.name===target.name&&candidate.source_url===target.source_url)?.name;
   }
   if(!profileName)return NextResponse.json({error:'Kandidat PIC tidak ditemukan pada perusahaan ini.'},{status:404});
   query=linkedinSearchQuery(profileName,company.name);
  }
  const rates=await db.from('credit_action_rates').select('id').eq('action',v.kind==='company'?'company_research':'pic_research').eq('enabled',true).lte('effective_from',new Date().toISOString()).or('effective_to.is.null,effective_to.gt.'+new Date().toISOString()).limit(1);
  if(rates.error||rates.data?.length)return NextResponse.json({error:'Penagihan riset memerlukan koneksi worker kredit sebelum tarif diaktifkan.'},{status:503});
  if(!process.env.FIRECRAWL_API_KEY)return NextResponse.json({error:'Layanan riset belum terhubung'},{status:503});
  const budget=await adminDb().rpc('reserve_provider_usage',{w:v.workspace_id,actor:user.id,k:v.kind});if(budget.error)return NextResponse.json({error:'Batas riset akun/server tercapai. Coba lagi nanti.'},{status:429});
  let queries=[query];
  if(v.kind==='company'&&!v.query){
   const usage=await adminDb().rpc('reserve_provider_usage',{w:v.workspace_id,actor:user.id,k:'leo'});
   if(usage.error)return NextResponse.json({error:'Batas analisis produk tercapai. Coba lagi nanti.'},{status:429});
   queries=await planCompanySearch(facts,icp);
   query=queries[0];
  }
  const reserved=await db.rpc('reserve_research',{w:v.workspace_id,p:v.product_id,k:v.kind,q:query});if(reserved.error)return NextResponse.json({error:'Batas riset workspace tercapai. Tunggu satu menit dan coba lagi.'},{status:429});
  const id=reserved.data as string;
  try{
   const sourceOptions=profileName?{country:'ID'}:{
    ...(company&&v.scope==='company'?{includeDomains:[company.domain]}:{excludeDomains:['linkedin.com','facebook.com','instagram.com','tiktok.com']}),
    scrapeOptions:{formats:['markdown'],onlyMainContent:true,timeout:15000,...(v.kind==='company'?{parsers:[]}:{})},
   };
   const timeout=50000;
   const responses=await Promise.allSettled(queries.map(async phrase=>{
    const response=await fetch('https://api.firecrawl.dev/v2/search',{
     method:'POST',
     headers:{Authorization:`Bearer ${process.env.FIRECRAWL_API_KEY}`,'Content-Type':'application/json'},
     body:JSON.stringify({query:phrase,limit:v.kind==='company'?30:5,sources:[{type:'web'}],domainTools:false,...sourceOptions,timeout}),
     signal:AbortSignal.timeout(timeout+3000),redirect:'error',
    });
    if(!response.ok)return {status:response.status};
    const raw=await response.json();
    if(raw.success!==true)return {status:502};
    const pages:Record<string,unknown>[]=Array.isArray(raw.data?.web)?raw.data.web:[];
    return {status:200,pages};
   }));
   const completed=responses.flatMap(response=>response.status==='fulfilled'&&response.value.pages?[response.value.pages]:[]);
   if(!completed.length){
    const failure=responses.find(response=>response.status==='fulfilled');
    const status=failure?.status==='fulfilled'?failure.value.status:502;
    await db.from('research_runs').update({status:'failed',error_code:`provider_${status}`}).eq('workspace_id',v.workspace_id).eq('id',id);
    return NextResponse.json({error:researchError(status)},{status:502});
   }
   const rows=v.kind==='company'?distinctCompanyRows(completed):completed[0];
   if(profileName&&company){
    const links=matchedLinkedinProfiles(rows,profileName,company.name);
    const results=links.map(url=>({url,title:'Profil LinkedIn',description:''}));
    const saved=await db.from('research_runs').update({status:'completed',results,error_code:''}).eq('workspace_id',v.workspace_id).eq('id',id);
    if(saved.error)throw new Error('Persistence failure');
    return NextResponse.json({links});
   }
   const results=normalizeEvidence(rows,v.kind==='company'?companySourceLimit:5).filter(r=>!company||v.scope==='public'||new URL(r.url).hostname===company.domain||new URL(r.url).hostname.endsWith('.'+company.domain));
   const sources=results.flatMap(result=>{
    const row=rows.find(item=>typeof item?.url==='string'&&publicEvidenceUrl(item.url)===result.url);
    const maxText=v.kind==='company'?6500:18000;
    return typeof row?.markdown==='string'&&row.markdown.trim()?[{
     url:result.url,title:result.title,text:[result.title,result.description,row.markdown.slice(0,maxText)].join('\n'),
    }]:[];
   });
   let errorCode=completed.length<queries.length?'partial_search':'';
   if(sources.length){
    try{
     const usage=await adminDb().rpc('reserve_provider_usage',{w:v.workspace_id,actor:user.id,k:'leo'});
     if(usage.error)throw new AIProviderError('ai_rate_limited','Batas pengenalan nama tercapai.',429);
     // Small batches keep each AI output within its token budget at 30 companies.
     const size=v.kind==='company'?6:sources.length;
     const batches=[];
     for(let index=0;index<sources.length;index+=size)batches.push(sources.slice(index,index+size));
     const analyses=await Promise.allSettled(batches.map(batch=>
      extractResearchCandidates(batch,v.kind,company,icp?.buyer_roles||product.buyer_roles,facts,icp,v.scope==='public'),
     ));
     const successful=analyses.filter(analysis=>analysis.status==='fulfilled');
     if(!successful.length){
      const failed=analyses.find(analysis=>analysis.status==='rejected');
      throw failed?.reason||new Error('Analysis unavailable');
     }
     const candidates=successful.flatMap(analysis=>analysis.value)
      .filter(candidate=>!excludedCandidate(candidate,icp?.exclusions||''))
      .sort((a,b)=>(b.fit_reasons?.length||0)-(a.fit_reasons?.length||0));
     if(successful.length<analyses.length)errorCode='names_partial';
     for(const result of results)result.candidates=candidates.filter(candidate=>candidate.source_url===result.url);
    }catch(e){errorCode=e instanceof AIProviderError?'names_'+e.code:'names_unavailable';}
   }
   else if(results.length)errorCode='names_source_unreadable';
   const saved=await db.from('research_runs').update({status:'completed',results,error_code:errorCode}).eq('workspace_id',v.workspace_id).eq('id',id).select('*').single();if(saved.error)throw new Error('Persistence failure');return NextResponse.json({run:saved.data});
  }catch{await db.from('research_runs').update({status:'failed',error_code:'unavailable'}).eq('workspace_id',v.workspace_id).eq('id',id);return NextResponse.json({error:researchError(500)},{status:502});}
 }catch(e){if(e instanceof AIProviderError)return NextResponse.json({error:e.message,code:e.code},{status:e.status});return NextResponse.json({error:'Permintaan riset tidak valid'},{status:400});}
}
