import{test}from'node:test';import assert from'node:assert/strict';import{companySourceLimit,distinctCompanyRows,normalizeEvidence,publicEvidenceUrl,researchError}from'../lib/research';
test('web evidence rejects credential/private/non-HTTPS URLs and limits/dedupes results',()=>{for(const url of ['javascript:alert(1)','http://example.com','https://localhost/a','https://127.0.0.1','https://10.0.0.1','https://user:secret@example.com','https://host.internal','https://[::1]'])assert.equal(publicEvidenceUrl(url),null);const data=normalizeEvidence([{url:'https://example.com',title:'Actual title',description:'Published snippet'},{url:'https://example.com/'},{url:'https://localhost'},...Array.from({length:10},(_,i)=>({url:`https://domain${i}.com`,title:'x'.repeat(500),description:'y'.repeat(4000)}))]);assert.equal(data.length,5);assert.equal(data[0].title,'Actual title');assert.equal(data[1].title.length,300);assert.equal(data[1].description.length,1500);});
test('provider failures return actionable safe messages without raw errors',()=>{assert.match(researchError(401),/terautentikasi/);assert.match(researchError(402),/Kuota/);assert.match(researchError(429),/Batas/);assert.match(researchError(500),/belum dapat/);});
test('company search combines phrases, prefers readable evidence, and caps unique domains',()=>{
 const second={url:'https://example.com/about',markdown:'Published company profile'};
 const sources=distinctCompanyRows([
  [{url:'https://www.example.com'},{url:'https://localhost'},...Array.from({length:40},(_,i)=>({url:`https://a${i}.example/`}))],
  [second,{url:'https://other.example/team',markdown:'Other profile'}],
 ]);
 assert.equal(sources.length,companySourceLimit);
 assert.equal(sources[0],second);
 assert.equal(sources[1].url,'https://other.example/team');
 assert.equal(normalizeEvidence(sources,companySourceLimit).length,companySourceLimit);
});
